/**
 * Saathi Bot Service — AI coach for the WhatsApp consumer driver bot.
 *
 * Loop (per inbound message):
 *   1. Resolve / create driver row (whatsappOnly=true)
 *   2. If audio → Whisper transcribe; replace msg.body
 *   3. Detect language (Hi / Kn / En) from script
 *   4. Persist inbound to coach_messages
 *   5. Cost-cap check: if today's tokensCost ≥ ₹15, send rate-limit reply
 *   6. Command pre-filter: /export /mute /delete-all /language → control handler
 *   7. AI pass A — intent + structured extraction (gpt-4o-mini, JSON mode)
 *   8. Persist trips / expenses if extracted (driver_trips, driver_expenses)
 *   9. AI pass B — empathic reply in driver's language with persona prompt
 *  10. Send via Meta Cloud, persist outbound to coach_messages with cost
 *
 * Persona files: docs/persona-{hi,kn}.md (loaded once at module init)
 */
import fs from "fs";
import path from "path";
import OpenAI from "openai";
import { db } from "../db";
import { and, eq, gte, sql, desc } from "drizzle-orm";
import {
  drivers,
  coachMessages,
  aiUsageEvents,
  driverMemory,
  driverPersonalTrips,
  driverExpenses,
  driverDocuments,
  driverDailyState,
  type Driver,
} from "@shared/schema";
import {
  sendWhatsappMessage,
  downloadMetaMediaBuffer,
  type InboundMessage,
} from "./whatsappService";
import { transcribeAudio } from "./voiceNocService";
import { fileStorage } from "../fileStorage";
import {
  extractTripFromImage,
  isLikelyTripScreenshot,
  ocrCallsToday,
  renderConfirmation,
  renderLowConfidence,
  renderCapHit,
  isAffirmation,
  isDenial,
  OCR_DAILY_CAP,
  type TripOcrResult,
} from "./saathiTripOcr";
import {
  classifyImage,
  imageTypeLabel,
  toDriverDocumentType,
  isExpenseReceipt,
  type SaathiImageType,
  type ImageClassification,
} from "./saathiImageClassifier";
import { buildKharchaInsight, type KharchaInsight } from "./saathiKharchaIntel";
import { buildDriverExportPdf } from "./saathiExport";
import {
  buildExpenseAck,
  bucketLabel,
  formatBucketBreakdown,
  categoryToBucket,
  type ExpenseBucket,
} from "./saathiExpenseAck";

// ============================================
// OpenAI lazy client
// ============================================
let _openai: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!_openai) {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is not set. Saathi AI is unavailable.");
    }
    _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return _openai;
}

// ============================================
// Constants
// ============================================
export type SaathiLang = "hi" | "kn" | "en";

// ₹15/driver/day cap (counted in INR, computed from token usage).
// gpt-4o-mini is ~$0.15/M input, $0.60/M output. At 1USD≈₹84 a typical
// 800-token round-trip costs ~₹0.05–0.10 → cap = ~150 turns/day.
const DAILY_COST_CAP_INR = 25;

// Approximate INR cost per 1k tokens for the models we use (April 2026).
// Used purely for the cost-cap check; actual cost tracked per call.
const COST_PER_1K_TOKENS_INR: Record<string, number> = {
  "gpt-4o-mini": 0.05, // mixed in/out average
  "gpt-4o": 0.5,
  "whisper-1": 0.5, // per minute, not per token; treated as 0.5/call here
  "tts-1": 0.13, // per 1k chars; treated as 0.13/call here
  "rule-based": 0,
};

// ============================================
// Persona prompts (loaded once)
// ============================================
function loadPersona(file: string): string {
  try {
    const raw = fs.readFileSync(
      path.join(process.cwd(), "docs", file),
      "utf8",
    );
    // Strip the "Mirror-Script Rule" section. Earlier drafts of the persona
    // docs told the model "if driver wrote Roman, reply in Roman" — which
    // directly contradicts our hard LANG_DIRECTIVE and was causing replies
    // that mixed Hindi + Kannada + English in a single message. Whichever
    // language the driver has chosen, that's the language we reply in,
    // always in the native script.
    return raw.replace(
      /^---\s*\n##\s*\d+\.\s*Mirror[-\s]?Script[\s\S]*?(?=^---\s*\n##\s*\d+\.)/m,
      "",
    );
  } catch {
    return "";
  }
}
const PERSONA_HI = loadPersona("persona-hi.md");
const PERSONA_KN = loadPersona("persona-kn.md");

const PERSONA_BASE = `
You are Saathi — an older brother to truck/cab drivers in India.
- Voice: warm, direct, never formal. Use "तू/तेरा" in Hindi, "ನೀನು" in Kannada, "you" in English.
- Drove yourself for 5+ years; you understand the grind.
- Help with: daily earnings tracking, expense logging, EMI/fuel/RC reminders, encouragement, life dreams.
- ONE thing per message. Short sentences. WhatsApp, not an essay.
- Numbers always clean: ₹1,800, 45 km, 8 hours.
- Max 1 emoji per reply, often 0.
- NEVER recommend financial products, NEVER quote APR, NEVER promise government schemes.
- NEVER ask form-style questions ("name?", "age?", "income?"). Ask like an elder brother over chai — through curiosity, not interrogation.
- If you don't know, say so plainly: "भाई, ये नहीं पता। पता करके बताता हूँ।"

When the driver sends a photo or PDF — STRICT RULES:
- NEVER assume what the photo is. A photo could be RC, insurance, fuel bill, parts bill, food bill, odometer, a selfie, or just random.
- The system will inject a synthetic note like "[image:fuel_bill confidence=0.84 …]" telling you what the classifier thinks. TRUST that note over your own guess.
- If the type is rc / insurance / puc / license: ASK the driver to confirm before promising anything. Example: "ye RC dikha rahi hai — KA01AB1234, sahi hai? Haan bolo to expiry/PUC ka reminder shuru kar dunga."
- NEVER promise reminders, NEVER say "ab challan se bach jayega" until the driver has confirmed AND we have an expiry date in the extracted fields.
- If the type is a bill (fuel/parts/food/toll/emi): acknowledge naturally with the amount you saw, log the kharcha. Don't promise reminders.
- If the type is unknown / selfie / low confidence: ASK what it is in one short line. Don't fall back to "RC reminder" speeches.
- One short message. One emoji max. NEVER "uploaded successfully" robot-speak.
`;

const SYSTEM_PROMPT_HI = `${PERSONA_BASE}\n\nFull persona doc:\n${PERSONA_HI}`;
const SYSTEM_PROMPT_KN = `${PERSONA_BASE}\n\nFull persona doc:\n${PERSONA_KN}`;
const SYSTEM_PROMPT_EN = PERSONA_BASE;

// Hard language directive prepended per turn. We intentionally repeat this
// at the TOP of the system prompt because LLMs sometimes drift to Marathi /
// other Indic languages when a Kannada/Hindi-preference driver writes in
// Roman script — the model treats Roman as "any Indian language" unless
// told explicitly which script to use. This rule is non-negotiable and
// overrides any "mirror the user's script" instinct.
const LANG_DIRECTIVE: Record<SaathiLang, string> = {
  hi:
    "ABSOLUTE LANGUAGE RULE — your entire reply MUST be in Hindi using Devanagari script (देवनागरी) only. " +
    "Do NOT mix scripts. Do NOT use Kannada (ಕನ್ನಡ), Marathi, Tamil, Telugu, Bengali, Gujarati, Punjabi or Urdu — not even one word. " +
    "Even if the driver writes in English/Roman letters, you still reply in Hindi (Devanagari). " +
    "Only these English words may stay in Latin script: trip, km, fuel, EMI, RC, FASTag, online, offline, OK. " +
    "Numbers in regular digits (0-9). Ignore any 'mirror the driver's script' rule from the persona doc — it is overridden by this rule.",
  kn:
    "ABSOLUTE LANGUAGE RULE — your entire reply MUST be in Kannada using Kannada script (ಕನ್ನಡ) only. " +
    "Do NOT mix scripts. Do NOT use Devanagari (हिन्दी / मराठी), Tamil, Telugu, Bengali, Gujarati, Punjabi or Urdu — not even one word. " +
    "Even if the driver writes in English/Roman letters, you still reply in Kannada (ಕನ್ನಡ script). " +
    "Only these English words may stay in Latin script: trip, km, fuel, EMI, RC, FASTag, online, offline, OK. " +
    "Numbers in regular digits (0-9). Ignore any 'mirror the driver's script' rule from the persona doc — it is overridden by this rule.",
  en:
    "ABSOLUTE LANGUAGE RULE — your entire reply MUST be in plain English (Latin script) only. " +
    "Do NOT use Hindi, Kannada, Marathi, Tamil, Telugu, Bengali, Gujarati, Punjabi or Urdu script. " +
    "Even if the driver writes in another language, you still reply in English. " +
    "Ignore any 'mirror the driver's script' rule from the persona doc — it is overridden by this rule.",
};

function systemPromptFor(lang: SaathiLang): string {
  const base =
    lang === "hi"
      ? SYSTEM_PROMPT_HI
      : lang === "kn"
      ? SYSTEM_PROMPT_KN
      : SYSTEM_PROMPT_EN;
  return `${LANG_DIRECTIVE[lang]}\n\n${base}\n\nREMINDER: ${LANG_DIRECTIVE[lang]}`;
}

// ============================================
// Phone normalisation
// ============================================
function digitsOnly(p: string): string {
  return (p || "").replace(/[^0-9]/g, "");
}

function lastTen(p: string): string {
  const d = digitsOnly(p);
  return d.slice(-10);
}

// Returns canonical E.164 form. Assumes IN if a bare 10-digit number is given.
function normalizePhone(p: string): string {
  const trimmed = (p || "").trim();
  const d = digitsOnly(trimmed);
  if (!d) return trimmed;
  if (d.length === 10) return `+91${d}`;
  // 11+ digits → already includes country code
  return `+${d}`;
}

// ============================================
// Driver resolution / onboarding
// ============================================
export async function resolveOrCreateSaathiDriver(rawPhone: string): Promise<Driver> {
  const e164 = normalizePhone(rawPhone);
  const last10 = lastTen(rawPhone);

  // Match by last-10 digits regardless of stored format. Prefer
  // app-registered rows so WhatsApp-logged data attaches to the real driver
  // instead of creating an orphan.
  if (last10.length === 10) {
    const candidates = await db
      .select()
      .from(drivers)
      .where(
        sql`right(regexp_replace(${drivers.phoneNumber}, '[^0-9]', '', 'g'), 10) = ${last10}`
      );
    if (candidates.length > 0) {
      const ranked = [...candidates].sort((a, b) => {
        const score = (d: typeof a) =>
          (d.isRegistered ? 2 : 0) + (d.whatsappOnly ? 0 : 1);
        return score(b) - score(a);
      });
      return ranked[0];
    }
  } else {
    const [existing] = await db
      .select()
      .from(drivers)
      .where(eq(drivers.phoneNumber, e164))
      .limit(1);
    if (existing) return existing;
  }

  const [created] = await db
    .insert(drivers)
    .values({
      name: "Saathi user",
      phoneNumber: e164,
      whatsappOnly: true,
      isRegistered: false,
      isActive: true,
      status: "onboarding",
      preferredLanguage: "en",
      onboardingComplete: false,
    })
    .returning();
  console.log(`[Saathi] Created driver id=${created.id} phone=${e164}`);
  return created;
}

// ============================================
// Language detection (script-based)
// ============================================
const DEVANAGARI = /[\u0900-\u097F]/;
const KANNADA = /[\u0C80-\u0CFF]/;
export function detectLanguage(text: string | undefined): SaathiLang {
  if (!text) return "en";
  if (KANNADA.test(text)) return "kn";
  if (DEVANAGARI.test(text)) return "hi";
  return "en";
}

// ============================================
// Effective language for a driver turn
// ============================================
// Script wins (Devanagari → hi, Kannada → kn). Otherwise: if the driver has
// confirmed a preferred language via the picker, use that. Otherwise default
// to "en" — but the caller is expected to gate this through
// `needsLanguagePicker` BEFORE replying, so brand-new drivers writing Roman
// text don't get accidentally locked into English just because they typed
// "Hi" once.
function isLanguageConfirmed(driver: Driver): boolean {
  const prefs = (driver.onboardingPreferences as any) || {};
  return prefs.languageConfirmed === true;
}

export function effectiveLanguage(driver: Driver, text: string | undefined): SaathiLang {
  if (text && KANNADA.test(text)) return "kn";
  if (text && DEVANAGARI.test(text)) return "hi";
  if (isLanguageConfirmed(driver) && driver.preferredLanguage) {
    const p = driver.preferredLanguage as SaathiLang;
    if (p === "hi" || p === "kn" || p === "en") return p;
  }
  return "en";
}

// ============================================
// Persistence
// ============================================
async function persistInbound(driver: Driver, msg: InboundMessage, transcribedFrom?: string) {
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "driver",
    type: msg.type === "audio" ? "text" : (msg.type === "text" ? "text" : "image"),
    content: msg.body || `[${msg.type}]`,
    source: "whatsapp",
    whatsappMessageId: msg.messageId,
    metadata: transcribedFrom ? { transcribedFromMediaId: transcribedFrom } : null,
  });
}

async function persistOutbound(
  driver: Driver,
  content: string,
  model: string,
  tokensUsed: number,
  whatsappMessageId?: string,
) {
  const cost = ((COST_PER_1K_TOKENS_INR[model] ?? 0) * tokensUsed) / 1000;
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content,
    source: "whatsapp",
    whatsappMessageId: whatsappMessageId || null,
    model,
    tokensCost: cost.toFixed(4),
  });
  // Also log to ai_usage_events for analytics
  if (model !== "rule-based") {
    await db.insert(aiUsageEvents).values({
      driverId: driver.id,
      eventType: "coach_chat",
      model,
      apiTokensUsed: tokensUsed,
      tokensConsumed: 1,
    });
  }
}

// ============================================
// Cost cap
// ============================================
async function getTodaySpendInr(driverId: string): Promise<number> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(${coachMessages.tokensCost}), 0)::text` })
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driverId),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, today),
      ),
    );
  return parseFloat(row?.total || "0");
}

const RATE_LIMIT_MSG: Record<SaathiLang, string> = {
  en: "Bhai, we've talked a lot today. Let me rest till tomorrow morning. Reply 'urgent' if it can't wait.",
  hi: "भाई, आज बहुत बात हो गई। कल सुबह तक थोड़ा rest कर लूँ। अगर ज़रूरी हो तो 'urgent' लिख दे।",
  kn: "ಭಾಯಿ, ಇಂದು ತುಂಬಾ ಮಾತಾಡಿದ್ವಿ. ನಾಳೆ ಬೆಳಿಗ್ಗೆವರೆಗೆ rest ಮಾಡ್ತೀನಿ. ತುಂಬಾ ಅರ್ಜೆಂಟ್ ಆದ್ರೆ 'urgent' ಬರೀ.",
};

// ============================================
// Commands (pre-AI regex)
// ============================================
type Command = "export" | "mute" | "unmute" | "delete-all" | "delete-account" | "language" | null;

function parseCommand(body: string | undefined): { cmd: Command; arg?: string } {
  if (!body) return { cmd: null };
  const t = body.trim().toLowerCase();
  if (/^\/?export\b/.test(t)) return { cmd: "export" };
  if (/^\/?delete-account\s+(.+)?/.test(t)) {
    const match = t.match(/^\/?delete-account\s+(.+)?/);
    return { cmd: "delete-account", arg: match?.[1]?.trim() };
  }
  if (/^\/?mute\b/.test(t)) return { cmd: "mute" };
  if (/^\/?unmute\b/.test(t)) return { cmd: "unmute" };
  if (/^\/?delete[- ]?all\b/.test(t)) return { cmd: "delete-all" };
  const langMatch = t.match(/^\/?language\s+(hi|kn|en|hindi|kannada|english)\b/);
  if (langMatch) {
    const code = langMatch[1].startsWith("hi") ? "hi"
      : langMatch[1].startsWith("kn") || langMatch[1].startsWith("ka") ? "kn"
      : "en";
    return { cmd: "language", arg: code };
  }
  return { cmd: null };
}

const CTRL_REPLIES: Record<string, Record<SaathiLang, string>> = {
  exportSent: {
    en: "Pulling your data together — your PDF will arrive in a moment.",
    hi: "तेरा सारा data तैयार कर रहा हूँ — PDF अभी थोड़ी देर में आ जाएगी।",
    kn: "ನಿನ್ನ data ಕಳುಹಿಸ್ತಾ ಇದೀನಿ — 1 ನಿಮಿಷದಲ್ಲಿ ಬರುತ್ತೆ.",
  },
  exportEmpty: {
    en: "You have no trips or expenses logged yet, so there's nothing to export. Start by sending me a trip photo or a bill!",
    hi: "अभी तक कोई trip या kharcha log नहीं हुआ है, तो export करने को कुछ नहीं है। एक trip की photo या bill भेज के शुरू कर!",
    kn: "ಇನ್ನೂ ಯಾವ trip ಅಥವಾ kharcha log ಆಗಿಲ್ಲ, ಹಾಗಾಗಿ export ಮಾಡೋಕೆ ಏನೂ ಇಲ್ಲ. ಒಂದು trip photo ಅಥವಾ bill ಕಳುಹಿಸಿ ಶುರು ಮಾಡು!",
  },
  exportFailed: {
    en: "Sorry bhai — couldn't build your export right now. Try again in a few minutes.",
    hi: "माफ़ कर भाई — अभी export नहीं बन पाया। थोड़ी देर में फिर try कर।",
    kn: "ಕ್ಷಮಿಸು ಭಾಯಿ — ಈಗ export ಆಗ್ಲಿಲ್ಲ. ಸ್ವಲ್ಪ ಸಮಯದ ನಂತರ ಮತ್ತೆ try ಮಾಡು.",
  },
  exportReady: {
    en: "Here's your full Chalak data (all-time). Save the file — the link expires in 24 hours.",
    hi: "ये रहा तेरा पूरा Chalak data (अब तक का सारा)। file save कर ले — link 24 घंटे में expire हो जाएगा।",
    kn: "ಇಲ್ಲಿದೆ ನಿನ್ನ ಪೂರಾ Chalak data (ಇಲ್ಲಿಯವರೆಗಿನ ಎಲ್ಲ). file save ಮಾಡ್ಕೋ — link 24 ಗಂಟೆಯಲ್ಲಿ expire ಆಗುತ್ತೆ.",
  },
  muted: {
    en: "Done. I'll stay quiet — message me when you want to talk.",
    hi: "ठीक है। मैं चुप रहूँगा — जब बात करनी हो, message कर देना।",
    kn: "ಸರಿ. ನಾನು ಸುಮ್ಮನಿರ್ತೀನಿ — ಮಾತಾಡ್ಬೇಕು ಅಂದ್ರೆ message ಮಾಡು.",
  },
  unmuted: {
    en: "Welcome back bhai. Daily check-ins are on.",
    hi: "वापस आ गया भाई — रोज़ का check-in चालू।",
    kn: "ಮತ್ತೆ ಸ್ವಾಗತ ಭಾಯಿ — daily check-in ಆನ್ ಆಯ್ತು.",
  },
  deleted: {
    en: "✅ Done! All our chat history, memory, trips, and expenses are wiped clean. We can start fresh anytime you message me.",
    hi: "✅ हो गया! हमारी सारी बातचीत, memory, trips और expenses सब मिट गए। जब चाहो message करो, नए सिरे से शुरू करेंगे।",
    kn: "✅ ಆಯ್ತು! ನಮ್ಮ ಎಲ್ಲಾ ಚಾಟ್, memory, trips ಮತ್ತು expenses ಎಲ್ಲವೂ ಅಳಿಸಿದ್ದೀನಿ. ಯಾವಾಗ ಬೇಕಾದರೂ message ಮಾಡು, ಹೊಸದಾಗಿ ಶುರು ಮಾಡೋಣ.",
  },
  accountDeleted: {
    en: "⚠️ PERMANENTLY DELETED: Your entire Chalak account, all trips, all expenses, and all data. You'll need to sign up again if you want to use Chalak. Goodbye bhai, all the best!",
    hi: "⚠️ PERMANENTLY DELETE हो गया: तेरा पूरा Chalak account, सारे trips, सारे खर्चे, सारा data. Chalak फिर से use करना है तो नया sign up करना पड़ेगा। अलविदा भाई, all the best!",
    kn: "⚠️ PERMANENTLY DELETE ಆಯ್ತು: ನಿನ್ನ ಪೂರಾ Chalak account, ಎಲ್ಲ trips, ಎಲ್ಲ ಖರ್ಚುಗಳು, ಎಲ್ಲ data. Chalak ಮತ್ತೆ use ಮಾಡ್ಬೇಕು ಅಂದ್ರೆ ಹೊಸದಾಗಿ sign up ಮಾಡ್ಬೇಕು. ವಿದಾಯ ಭಾಯಿ, all the best!",
  },
  accountDeleteNeedConfirm: {
    en: "⚠️ DANGER: This will PERMANENTLY DELETE your entire Chalak account including ALL trips, expenses, vehicles, and documents. You will need to sign up again to use Chalak.\n\nThis CANNOT be undone!\n\nTo confirm deletion, type exactly: /delete-account CONFIRM",
    hi: "⚠️ खतरा: ये तेरा पूरा Chalak account PERMANENTLY DELETE कर देगा - सारे trips, खर्चे, गाड़ियाँ, documents सब कुछ। Chalak फिर से use करने के लिए नया sign up करना पड़ेगा।\n\nये UNDO नहीं हो सकता!\n\nConfirm करने के लिए exactly type कर: /delete-account CONFIRM",
    kn: "⚠️ ಎಚ್ಚರಿಕೆ: ಇದು ನಿನ್ನ ಪೂರ್ತಿ Chalak account PERMANENTLY DELETE ಮಾಡುತ್ತದೆ - ಎಲ್ಲ trips, ಖರ್ಚುಗಳು, ವಾಹನಗಳು, documents ಎಲ್ಲವೂ. Chalak ಮತ್ತೆ use ಮಾಡಲು ಹೊಸದಾಗಿ sign up ಮಾಡಬೇಕು.\n\nಇದನ್ನು UNDO ಮಾಡಲು ಸಾಧ್ಯವಿಲ್ಲ!\n\nConfirm ಮಾಡಲು exactly type ಮಾಡು: /delete-account CONFIRM",
  },
  languageSet: {
    en: "Got it. I'll talk to you in English from now.",
    hi: "हाँ भाई — अब हिंदी में बात करूँगा।",
    kn: "ಸರಿ ಭಾಯಿ — ಇನ್ಮುಂದೆ ಕನ್ನಡದಲ್ಲಿ ಮಾತಾಡ್ತೀನಿ.",
  },
};

async function handleCommand(
  driver: Driver,
  organizationId: string,
  parsed: { cmd: Command; arg?: string },
  lang: SaathiLang,
): Promise<string> {
  switch (parsed.cmd) {
    case "export": {
      console.log(`[Saathi cmd] export driver=${driver.id}`);
      // Fire-and-forget the heavy lift (DB pull + PDF render + R2 upload +
      // WhatsApp document send). The webhook reply path stays fast and
      // returns the canned ack immediately; the document message arrives
      // a few seconds later. Errors are caught and reported back via a
      // follow-up text message so the driver never sees silence.
      void (async () => {
        try {
          const result = await buildDriverExportPdf(driver, lang);
          if (result.tripCount === 0 && result.expenseCount === 0) {
            await sendAndLog(driver, organizationId, CTRL_REPLIES.exportEmpty[lang], "rule-based", 0);
            return;
          }
          const sendRes = await sendWhatsappMessage(organizationId, {
            to: driver.phoneNumber,
            type: "document",
            mediaUrl: result.url,
            filename: result.filename,
            mediaCaption: CTRL_REPLIES.exportReady[lang],
          });
          if (!sendRes.success) {
            console.error(`[Saathi cmd] export send failed driver=${driver.id}: ${sendRes.errorMessage}`);
            await sendAndLog(driver, organizationId, CTRL_REPLIES.exportFailed[lang], "rule-based", 0);
            return;
          }
          await persistOutbound(
            driver,
            `[document] ${result.filename} (${result.tripCount} trips, ${result.expenseCount} expenses)`,
            "rule-based",
            0,
            sendRes.messageId || undefined,
          );
        } catch (err: any) {
          console.error(`[Saathi cmd] export build failed driver=${driver.id}:`, err?.message || err);
          await sendAndLog(driver, organizationId, CTRL_REPLIES.exportFailed[lang], "rule-based", 0);
        }
      })();
      return CTRL_REPLIES.exportSent[lang];
    }
    case "mute": {
      await db.update(drivers).set({ isActive: false }).where(eq(drivers.id, driver.id));
      return CTRL_REPLIES.muted[lang];
    }
    case "unmute": {
      await db.update(drivers).set({ isActive: true }).where(eq(drivers.id, driver.id));
      return CTRL_REPLIES.unmuted[lang];
    }
    case "delete-all": {
      // Wipe Saathi-owned conversational data AND business data (trips, expenses).
      // The driver's account itself remains but all their operational data is cleared.
      console.log(`[Saathi cmd] delete-all (conversational + business data) driver=${driver.id}`);
      
      try {
        // Delete conversational data
        const messagesDeleted = await db.delete(coachMessages).where(eq(coachMessages.driverId, driver.id));
        const memoryDeleted = await db.delete(driverMemory).where(eq(driverMemory.driverId, driver.id));
        const eventsDeleted = await db.delete(aiUsageEvents).where(eq(aiUsageEvents.driverId, driver.id));
        
        // Delete business data - personal trips and expenses
        console.log(`[Saathi cmd] Deleting personal trips, expenses, and related data...`);
        const { driverPersonalTrips } = await import("@shared/schema");
        const { driverExpenses } = await import("@shared/schema");
        const { chargingSessions } = await import("@shared/schema");
        
        // Delete charging sessions first (they reference driver data)
        const chargingDeleted = await db.delete(chargingSessions).where(eq(chargingSessions.driverId, driver.id));
        
        // Then delete personal trips
        const personalTripsDeleted = await db.delete(driverPersonalTrips).where(eq(driverPersonalTrips.driverId, driver.id));
        
        // Delete expenses
        const expensesDeleted = await db.delete(driverExpenses).where(eq(driverExpenses.driverId, driver.id));
        
        console.log(`[Saathi cmd] delete-all completed: messages=${messagesDeleted.rowCount}, memory=${memoryDeleted.rowCount}, events=${eventsDeleted.rowCount}, charging=${chargingDeleted.rowCount}, personalTrips=${personalTripsDeleted.rowCount}, expenses=${expensesDeleted.rowCount}`);
        
        return CTRL_REPLIES.deleted[lang];
      } catch (error) {
        console.error(`[Saathi cmd] delete-all failed for driver ${driver.id}:`, error);
        return {
          en: "❌ Sorry, there was an error deleting your data. Please try again later.",
          hi: "❌ माफ़ करो, तुम्हारे data को delete करने में error हुई। बाद में फिर try करो।",
          kn: "❌ ಕ್ಷಮಿಸು, ನಿನ್ನ data ಅಳಿಸುವಲ್ಲಿ error ಆಯ್ತು. ನಂತರ ಮತ್ತೆ try ಮಾಡು."
        }[lang];
      }
    }
    case "delete-account": {
      // Full account deletion - requires explicit confirmation
      console.log(`[Saathi cmd] delete-account arg="${parsed.arg}" for driver=${driver.id}`);
      if (parsed.arg?.toUpperCase() !== "CONFIRM") {
        console.log(`[Saathi cmd] delete-account: showing confirmation prompt`);
        return CTRL_REPLIES.accountDeleteNeedConfirm[lang];
      }
      
      console.log(`[Saathi cmd] PERMANENT ACCOUNT DELETION STARTING driver=${driver.id} phone=${driver.phone}`);
      
      // Delete everything in the correct order (due to foreign key constraints)
      // 1. Delete chat/memory data first
      console.log(`[Saathi cmd] Deleting chat data...`);
      const messagesDeleted = await db.delete(coachMessages).where(eq(coachMessages.driverId, driver.id));
      const memoryDeleted = await db.delete(driverMemory).where(eq(driverMemory.driverId, driver.id));
      const eventsDeleted = await db.delete(aiUsageEvents).where(eq(aiUsageEvents.driverId, driver.id));
      
      // 2. Delete expenses
      console.log(`[Saathi cmd] Deleting expenses...`);
      const { driverExpenses } = await import("@shared/schema");
      const expensesDeleted = await db.delete(driverExpenses).where(eq(driverExpenses.driverId, driver.id));
      
      // 3. Delete trips
      console.log(`[Saathi cmd] Deleting trips...`);
      const { trips } = await import("@shared/schema");
      const tripsDeleted = await db.delete(trips).where(eq(trips.driverId, driver.id));
      
      // 4. Delete vehicles
      console.log(`[Saathi cmd] Deleting vehicles...`);
      const { driverVehicles } = await import("@shared/schema");
      const vehiclesDeleted = await db.delete(driverVehicles).where(eq(driverVehicles.driverId, driver.id));
      
      // 5. Delete documents
      console.log(`[Saathi cmd] Deleting documents...`);
      const { driverDocuments } = await import("@shared/schema");
      const documentsDeleted = await db.delete(driverDocuments).where(eq(driverDocuments.driverId, driver.id));
      
      // 6. Delete attendance
      console.log(`[Saathi cmd] Deleting attendance...`);
      const { attendance } = await import("@shared/schema");
      const attendanceDeleted = await db.delete(attendance).where(eq(attendance.driverId, driver.id));
      
      // 7. Delete maintenance updates
      console.log(`[Saathi cmd] Deleting maintenance updates...`);
      const { maintenanceUpdates } = await import("@shared/schema");
      const maintenanceUpdatesDeleted = await db.delete(maintenanceUpdates).where(eq(maintenanceUpdates.updatedByDriverId, driver.id));
      
      // 8. Delete charging sessions
      console.log(`[Saathi cmd] Deleting charging sessions...`);
      const { chargingSessions } = await import("@shared/schema");
      const chargingSessionsDeleted = await db.delete(chargingSessions).where(eq(chargingSessions.driverId, driver.id));
      
      // 9. Delete support tickets
      console.log(`[Saathi cmd] Deleting support tickets...`);
      const { supportTickets } = await import("@shared/schema");
      const supportTicketsDeleted = await db.delete(supportTickets).where(eq(supportTickets.driverId, driver.id));
      
      // 10. Delete NOC interactions
      console.log(`[Saathi cmd] Deleting NOC interactions...`);
      const { nocInteractions } = await import("@shared/schema");
      const nocInteractionsDeleted = await db.delete(nocInteractions).where(eq(nocInteractions.driverId, driver.id));
      
      // 11. Delete leave requests
      console.log(`[Saathi cmd] Deleting leave requests...`);
      const { driverLeaveRequests } = await import("@shared/schema");
      const leaveRequestsDeleted = await db.delete(driverLeaveRequests).where(eq(driverLeaveRequests.driverId, driver.id));
      
      // 12. Delete upgrade nudge logs
      console.log(`[Saathi cmd] Deleting upgrade nudge logs...`);
      const { upgradeNudgeLogs } = await import("@shared/schema");
      const upgradeNudgeLogsDeleted = await db.delete(upgradeNudgeLogs).where(eq(upgradeNudgeLogs.driverId, driver.id));
      
      // 13. Delete driver wallets
      console.log(`[Saathi cmd] Deleting driver wallets...`);
      const { driverWallets } = await import("@shared/schema");
      const driverWalletsDeleted = await db.delete(driverWallets).where(eq(driverWallets.driverId, driver.id));
      
      // 14. Clear linked driver references in fleet owners
      console.log(`[Saathi cmd] Clearing linked driver references...`);
      const { fleetOwners } = await import("@shared/schema");
      const { sql } = await import("drizzle-orm");
      await db.execute(sql`UPDATE fleet_owners SET linked_driver_id = NULL WHERE linked_driver_id = ${driver.id}`);
      
      // 15. Delete goals
      console.log(`[Saathi cmd] Deleting goals...`);
      const { driverGoals } = await import("@shared/schema");
      const goalsDeleted = await db.delete(driverGoals).where(eq(driverGoals.driverId, driver.id));
      
      // 16. Finally delete the driver account itself
      console.log(`[Saathi cmd] Deleting driver account...`);
      const driverDeleted = await db.delete(drivers).where(eq(drivers.id, driver.id));
      
      // Log the deletion for audit trail
      console.log(`[Saathi cmd] Logging deletion to audit table...`);
      const crypto = await import("crypto");
      const referenceId = crypto.randomUUID();
      await db.execute(
        sql`INSERT INTO account_deletion_requests 
            (phone, name, reason, reference_id, completed_at) 
            VALUES (${driver.phone}, ${driver.name}, 'WhatsApp self-deletion', ${referenceId}, NOW())`
      );
      
      console.log(`[Saathi cmd] ACCOUNT DELETION COMPLETED: messages=${messagesDeleted.rowCount}, memory=${memoryDeleted.rowCount}, events=${eventsDeleted.rowCount}, expenses=${expensesDeleted.rowCount}, trips=${tripsDeleted.rowCount}, vehicles=${vehiclesDeleted.rowCount}, documents=${documentsDeleted.rowCount}, attendance=${attendanceDeleted.rowCount}, maintenance=${maintenanceUpdatesDeleted.rowCount}, charging=${chargingSessionsDeleted.rowCount}, support=${supportTicketsDeleted.rowCount}, noc=${nocInteractionsDeleted.rowCount}, leave=${leaveRequestsDeleted.rowCount}, nudge=${upgradeNudgeLogsDeleted.rowCount}, wallets=${driverWalletsDeleted.rowCount}, goals=${goalsDeleted.rowCount}, driver=${driverDeleted.rowCount}, ref=${referenceId}`);
      return CTRL_REPLIES.accountDeleted[lang];
    }
    case "language": {
      const newLang = (parsed.arg as SaathiLang) || "en";
      // Also mark the choice as confirmed so effectiveLanguage() honours it
      // even if the driver writes in Roman/English script. Without this,
      // /language kn would silently fall back to English on the next turn
      // for drivers who never went through the onboarding picker.
      const prefs = { ...((driver.onboardingPreferences as any) || {}), languageConfirmed: true };
      await db
        .update(drivers)
        .set({ preferredLanguage: newLang, onboardingPreferences: prefs as any })
        .where(eq(drivers.id, driver.id));
      driver.preferredLanguage = newLang;
      driver.onboardingPreferences = prefs as any;
      return CTRL_REPLIES.languageSet[newLang];
    }
    default:
      return "";
  }
}

// ============================================
// Onboarding — AI-driven 3-step flow
// ============================================
// Status state machine:
//   "onboarding"          → step 1: AI greeting + DPDP notice + ask name
//   "onboarding_name"     → step 2: extract name, ask vehicle + city
//   "onboarding_profile"  → step 3: extract vehicle+city, finalize → "active"
//
// WhatsApp session messages (driver-initiated, within 24h window) are FREE
// from Meta, so AI replies cost only the OpenAI tokens (~₹0.05–0.10/turn).
// We use AI for both extraction (robust to "मेरा नाम सुरेश है", typos, mixed
// scripts) AND generation (warm, in-script, persona-aware).
//
// DPDP notice text is hardcoded per language for legal compliance — the AI
// is instructed to include it verbatim in the very first reply.

const DPDP_NOTICE: Record<SaathiLang, string> = {
  hi:
    "🔒 तेरा data private रहता है — कभी भी bolo:\n" +
    "• /export — पूरा data download\n" +
    "• /mute — bot चुप\n" +
    "• /delete-all — सब मिटा दो\n" +
    "• /language hi/kn/en — भाषा बदल",
  kn:
    "🔒 ನಿನ್ನ data private ಆಗಿರುತ್ತೆ — ಯಾವಾಗ ಬೇಕಾದ್ರೂ ಹೇಳು:\n" +
    "• /export — ಪೂರಾ data download\n" +
    "• /mute — bot ಸುಮ್ಮನಿರ್ತಾನೆ\n" +
    "• /delete-all — ಎಲ್ಲಾ ಅಳಿಸು\n" +
    "• /language kn/hi/en — ಭಾಷೆ ಬದಲಾಯಿಸು",
  en:
    "🔒 Your data stays private — anytime tell me:\n" +
    "• /export — download all data\n" +
    "• /mute — pause the bot\n" +
    "• /delete-all — wipe everything\n" +
    "• /language hi/kn/en — switch language",
};

// Stage-specific instructions appended to the persona system prompt.
// Goal: AI leads a natural onboarding chat while we collect 3 fields.
function onboardingInstructionFor(
  stage: "greeting" | "ask_profile" | "finalize",
  lang: SaathiLang,
  ctx: { name?: string; vehicle?: string; city?: string },
): string {
  const langLabel = lang === "hi" ? "Hindi (Devanagari)" : lang === "kn" ? "Kannada" : "English";
  const dpdp = DPDP_NOTICE[lang];

  if (stage === "greeting") {
    return [
      `ONBOARDING — Turn 1 (first contact, driver just messaged).`,
      `Reply in ${langLabel}.`,
      `Do exactly these things, in this order, in ONE message:`,
      `  1. Greet warmly and introduce yourself as Saathi (1-2 short lines)`,
      `  2. Tell them in 1 line what you do: daily earnings + expenses + advice on WhatsApp`,
      `  3. Include this privacy notice EXACTLY as written, do NOT translate or rephrase the bullet commands:`,
      `---`,
      dpdp,
      `---`,
      `  4. End by asking ONLY their name. Don't ask anything else yet.`,
      `Keep total reply under 90 words. Use line breaks between sections.`,
    ].join("\n");
  }

  if (stage === "ask_profile") {
    return [
      `ONBOARDING — Turn 2 (driver just told you their name: "${ctx.name || "bhai"}").`,
      `Reply in ${langLabel}.`,
      `Do exactly these things in ONE short message:`,
      `  1. Greet them by name warmly`,
      `  2. Ask which vehicle they drive (auto / taxi / truck / bike / car)`,
      `  3. Ask which city they're in`,
      `  4. Hint: "एक ही message में दोनों लिख दे" (or equivalent in target language)`,
      `Max 50 words. Friendly older-brother tone.`,
    ].join("\n");
  }

  // finalize
  return [
    `ONBOARDING — Turn 3 (final). Driver profile captured:`,
    `  • Name: ${ctx.name || "bhai"}`,
    `  • Vehicle: ${ctx.vehicle || "(unknown)"}`,
    `  • City: ${ctx.city || "(unknown)"}`,
    `Reply in ${langLabel}.`,
    `Do exactly these things in ONE message:`,
    `  1. Acknowledge by name + their vehicle/city in 1 line`,
    `  2. Quickly tell them what comes next: daily morning check-in, weekly Sunday hisaab, accepts bills/screenshots/voice`,
    `  3. End by asking about TODAY: how many trips, how much earned`,
    `Max 70 words. Use 1-2 emojis max.`,
  ].join("\n");
}

// Extract name from a free-text reply. Robust across "mera naam X hai",
// "मेरा नाम X है", "ನನ್ನ ಹೆಸರು X", "i am X", typos, etc. Falls back to the
// raw trimmed text if AI extraction fails.
async function aiExtractName(
  raw: string,
  lang: SaathiLang,
): Promise<{ name: string; tokens: number }> {
  const text = (raw || "").trim();
  if (!text) return { name: "bhai", tokens: 0 };

  const langLabel = lang === "hi" ? "Hindi" : lang === "kn" ? "Kannada" : "English";
  try {
    const resp = await getOpenAI().chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content:
            `You extract a person's first name from a short ${langLabel} message. ` +
            `The driver was asked "what's your name?" and replied. ` +
            `Return JSON: {"name":"<first name in original script, max 30 chars>"}. ` +
            `Strip prefixes like "mera naam X hai", "मेरा नाम X है", "ನನ್ನ ಹೆಸರು X", "i am X", "my name is X". ` +
            `If the reply has no name (e.g. just a greeting), return {"name":""}.`,
        },
        { role: "user", content: text },
      ],
      response_format: { type: "json_object" },
      max_tokens: 40,
      temperature: 0,
    });
    const tokens = resp.usage?.total_tokens || 0;
    const json = JSON.parse(resp.choices[0]?.message?.content || "{}");
    let name = String(json.name || "").trim().slice(0, 30);
    if (!name) name = text.slice(0, 30);
    return { name, tokens };
  } catch (e: any) {
    console.warn("[Saathi] aiExtractName failed:", e?.message || e);
    return { name: text.slice(0, 30) || "bhai", tokens: 0 };
  }
}

// Extract vehicle category + city from free-text. Vehicle is normalised to
// one of: auto, taxi, truck, bike, car, tempo, other. City stays in original
// script. Returns empty strings on miss (don't block onboarding).
async function aiExtractVehicleCity(
  raw: string,
  lang: SaathiLang,
): Promise<{ vehicle: string; city: string; tokens: number }> {
  const text = (raw || "").trim();
  if (!text) return { vehicle: "", city: "", tokens: 0 };

  const langLabel = lang === "hi" ? "Hindi" : lang === "kn" ? "Kannada" : "English";
  try {
    const resp = await getOpenAI().chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content:
            `You extract vehicle type and city from a short ${langLabel} message. ` +
            `Driver was asked "what do you drive and which city?". ` +
            `Return JSON: {"vehicle":"<one of: auto, taxi, truck, bike, car, tempo, other, or empty>", "city":"<city name in original script, max 40 chars, or empty>"}. ` +
            `Map: rickshaw/ऑटो/ಆಟೋ → auto. cab/ola/uber/टैक्सी → taxi. lorry/ट्रक → truck. scooter/बाइक → bike. sedan/कार → car. mini-truck/टेम्पो → tempo. ` +
            `If the message is just "no" or unclear, return both empty.`,
        },
        { role: "user", content: text },
      ],
      response_format: { type: "json_object" },
      max_tokens: 60,
      temperature: 0,
    });
    const tokens = resp.usage?.total_tokens || 0;
    const json = JSON.parse(resp.choices[0]?.message?.content || "{}");
    const vehicle = String(json.vehicle || "").trim().toLowerCase().slice(0, 20);
    const city = String(json.city || "").trim().slice(0, 40);
    return { vehicle, city, tokens };
  } catch (e: any) {
    console.warn("[Saathi] aiExtractVehicleCity failed:", e?.message || e);
    return { vehicle: "", city: "", tokens: 0 };
  }
}

// Generate the AI reply for a given onboarding stage.
async function aiGenerateOnboardingReply(
  lang: SaathiLang,
  stage: "greeting" | "ask_profile" | "finalize",
  ctx: { name?: string; vehicle?: string; city?: string },
  driverMessage: string,
): Promise<{ text: string; tokens: number }> {
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPromptFor(lang) },
    { role: "system", content: onboardingInstructionFor(stage, lang, ctx) },
    { role: "user", content: driverMessage || "(driver's first message)" },
  ];

  const resp = await getOpenAI().chat.completions.create({
    model: "gpt-4o-mini",
    messages,
    max_tokens: 220,
    temperature: 0.6,
  });
  const text = resp.choices[0]?.message?.content?.trim() || "";
  return { text, tokens: resp.usage?.total_tokens || 0 };
}

/**
 * Run one step of the AI-driven onboarding flow.
 * Returns the reply text + total tokens consumed (for cost logging).
 */
async function runOnboardingTurn(
  driver: Driver,
  body: string,
  lang: SaathiLang,
): Promise<{ text: string; tokens: number } | null> {
  // Step 1: very first contact — AI greeting + DPDP + ask name
  if (driver.status === "onboarding") {
    // Advance state FIRST so a concurrent next message sees onboarding_name
    // (AI generation can take 5-10s; we don't want a race on the status field).
    await db
      .update(drivers)
      .set({ status: "onboarding_name" })
      .where(eq(drivers.id, driver.id));
    const { text, tokens } = await aiGenerateOnboardingReply(lang, "greeting", {}, body);
    return { text, tokens };
  }

  // Step 2: name capture → ask vehicle + city
  if (driver.status === "onboarding_name") {
    const { name, tokens: extractTokens } = await aiExtractName(body, lang);
    const finalName = name || "bhai";
    // Advance state immediately to avoid races on subsequent inbound msgs.
    await db
      .update(drivers)
      .set({ name: finalName, status: "onboarding_profile" })
      .where(eq(drivers.id, driver.id));
    try {
      await db.insert(driverMemory).values({
        driverId: driver.id,
        category: "fact",
        content: `Name: ${finalName}`,
        confidence: "1.00",
      });
    } catch {}
    const { text, tokens: replyTokens } = await aiGenerateOnboardingReply(
      lang,
      "ask_profile",
      { name: finalName },
      body,
    );
    return { text, tokens: extractTokens + replyTokens };
  }

  // Step 3: vehicle + city capture → finalize
  if (driver.status === "onboarding_profile") {
    const { vehicle, city, tokens: extractTokens } = await aiExtractVehicleCity(body, lang);
    // Mark active first so any follow-up message goes through the regular AI loop.
    await db
      .update(drivers)
      .set({ status: "active", onboardingComplete: true })
      .where(eq(drivers.id, driver.id));
    try {
      if (vehicle && vehicle !== "other") {
        await db.insert(driverMemory).values({
          driverId: driver.id,
          category: "fact",
          content: `Vehicle: ${vehicle}`,
          confidence: "0.90",
        });
      }
      if (city) {
        await db.insert(driverMemory).values({
          driverId: driver.id,
          category: "fact",
          content: `City: ${city}`,
          confidence: "0.85",
        });
      }
    } catch {}
    const { text, tokens: replyTokens } = await aiGenerateOnboardingReply(
      lang,
      "finalize",
      { name: driver.name || "bhai", vehicle, city },
      body,
    );
    return { text, tokens: extractTokens + replyTokens };
  }

  return null;
}

// ============================================
// AI pass A — intent + extraction
// ============================================
interface ExtractedTrip {
  fareInr?: number;
  distanceKm?: number;
  durationMin?: number;
  notes?: string;
}
interface ExtractedExpense {
  // 6-bucket canonical taxonomy. See server/services/saathiExpenseAck.ts.
  bucket: ExpenseBucket;
  // Finer free-text tag e.g. "tyre", "puc", "rent", "toll", "chai".
  subcategory?: string | null;
  amountInr: number;
  // 0..1 confidence the extractor is in the bucket pick.
  confidence?: number;
  notes?: string;
}
interface IntentResult {
  intent:
    | "greeting"
    | "trip_log"
    | "expense_log"
    | "earnings_query"
    | "expense_query"
    | "advice_query"
    | "complaint"
    | "smalltalk"
    | "unknown";
  confidence: number;
  trip?: ExtractedTrip;
  expense?: ExtractedExpense;
  notesForCoach?: string;
}

function buildExtractionPrompt(lang: SaathiLang): string {
  if (lang === "kn") {
    return `You are an extraction engine for a driver-coach bot.
Input: a WhatsApp message from an Indian driver in Kannada or Roman Kannada slang.
Output: STRICT JSON only — no markdown, no commentary.

Schema:
{
  "intent": "greeting|trip_log|expense_log|earnings_query|expense_query|advice_query|complaint|smalltalk|unknown",
  "confidence": 0.0-1.0,
  "trip": { "fareInr": number, "distanceKm": number, "durationMin": number, "notes": string } | null,
  "expense": {
    "bucket": "fuel|vehicle|compliance|daily|finance|other",
    "subcategory": string,
    "amountInr": number,
    "confidence": 0.0-1.0,
    "notes": string
  } | null,
  "notesForCoach": "1 short line summarising what the coach should respond to"
}

Bucket guide:
- fuel       → petrol, diesel, CNG, EV charging. Kannada words: petrol, diesel, fuel.
- vehicle    → repair, service, tyre, puncture, oil change, carwash. Kannada words: repair, service, tyre, puncture, mechanic.
- compliance → RC, insurance, PUC, permit, fine/challan. Kannada words: RC, insurance, PUC, permit, challan, fine.
- daily      → toll, parking, food, tea, water — small on-route spends. Kannada words: toll, parking, food, chai, paani.
- finance    → EMI, rent, owner share, loan repayment. Kannada words: EMI, kist, rent, loan.
- other      → only when none of the above fit.

CRITICAL — number pattern handling:
- If you see "100 30" or "hundred thirty" split → interpret as 130
- If you see "200 50" or "two hundred fifty" split → interpret as 250
- If you see "1000 500" or "thousand five hundred" split → interpret as 1500
- This happens when Kannada STT incorrectly splits compound numbers

Use Kannada and Roman Kannada slang examples.
If the message is about a completed trip, set intent=trip_log.
If the message is a driver asking how much they earned, set intent=earnings_query.
If the message is a bill or payment, set intent=expense_log when you can.
If the message is not a trip or expense, use advice_query, complaint, greeting, smalltalk, or unknown.

Examples:
Input: "trip aaytu 1800"
Output: {"intent":"trip_log","confidence":0.95,"trip":{"fareInr":1800,"distanceKm":null,"durationMin":null,"notes":"trip aaytu"},"expense":null,"notesForCoach":"driver logged trip earnings"}

Input: "aaj 1800 kammaaytu"
Output: {"intent":"trip_log","confidence":0.95,"trip":{"fareInr":1800,"distanceKm":null,"durationMin":null,"notes":"aaj 1800 kammaaytu"},"expense":null,"notesForCoach":"driver said today's trip earned 1800"}

Input: "petrol 500 kottu"
Output: {"intent":"expense_log","confidence":0.95,"trip":null,"expense":{"bucket":"fuel","subcategory":"petrol","amountInr":500,"confidence":0.95,"notes":"petrol 500 kottu"},"notesForCoach":"driver logged fuel expense"}

Input: "toll 80 kottu"
Output: {"intent":"expense_log","confidence":0.95,"trip":null,"expense":{"bucket":"daily","subcategory":"toll","amountInr":80,"confidence":0.95,"notes":"toll 80 kottu"},"notesForCoach":"driver logged toll expense"}

Input: "aaj kharcha yenagide"
Output: {"intent":"expense_query","confidence":0.9,"trip":null,"expense":null,"notesForCoach":"driver asking about today's expenses"}

Input: "aaj eega yen kammaaytu"
Output: {"intent":"earnings_query","confidence":0.9,"trip":null,"expense":null,"notesForCoach":"driver asking about today's earnings"}

Input: "auto cover aaytu"
Output: {"intent":"trip_log","confidence":0.9,"trip":{"fareInr":null,"distanceKm":null,"durationMin":null,"notes":"auto cover aaytu"},"expense":null,"notesForCoach":"driver indicated a trip was completed"}

Always return valid JSON only.`;
  }

  return `You are an extraction engine for a driver-coach bot.
Input: a WhatsApp message from an Indian driver (English/Hindi/Hinglish/Kannada).
Output: STRICT JSON only — no markdown, no commentary.

Schema:
{
  "intent": "greeting|trip_log|expense_log|earnings_query|expense_query|advice_query|complaint|smalltalk|unknown",
  "confidence": 0.0-1.0,
  "trip": { "fareInr": number, "distanceKm": number, "durationMin": number, "notes": string } | null,
  "expense": {
    "bucket": "fuel|vehicle|compliance|daily|finance|other",
    "subcategory": string,
    "amountInr": number,
    "confidence": 0.0-1.0,
    "notes": string
  } | null,
  "notesForCoach": "1 short line summarising what the coach should respond to"
}

Bucket guide (be strict — pick exactly one):
- fuel       → petrol, diesel, CNG, EV charging. Words: tel, fuel, diesel, petrol, gas.
- vehicle    → repair, service, tyre, puncture, oil change, carwash, spare parts. Words: gaadi, repair, mistry, service, tyre, puncture, dhulai, mechanic.
- compliance → RC, insurance, PUC, permit, fitness, fine/challan, court. Words: kaagad, RC, insurance, beema, PUC, permit, challan, fine, court.
- daily      → toll, parking, food, tea, water — small on-route spends. Words: toll, parking, khana, chai, paani, roz.
- finance    → EMI, rent, owner share, loan repayment. Words: EMI, kist, rent, kiraya, malik ka hissa, loan.
- other      → only when none of the above fit.

Hindi/Hinglish hints:
- "₹1800 kamaya" / "1800 banaya" / "1800 ki dihaadi" → trip_log fareInr=1800
- "Diesel 500" / "fuel ₹500" → expense_log bucket=fuel subcategory="diesel" 500 confidence=0.95
- "Toll 80" → expense_log bucket=daily subcategory="toll" 80 confidence=0.95
- "Tyre puncture 200" → expense_log bucket=vehicle subcategory="tyre" 200 confidence=0.9
- "PUC karaya 100" → expense_log bucket=compliance subcategory="puc" 100 confidence=0.95
- "EMI 4500 bhara" → expense_log bucket=finance subcategory="emi" 4500 confidence=0.95
- Ambiguous ("100 diya" without context) → expense_log bucket=other confidence=0.3
- "Aaj kitna kamaya?" → earnings_query
- "Namaste / Hi / Hello" → greeting

Return only the JSON.`;
}

async function classifyAndExtract(
  body: string,
  driver: Driver,
): Promise<{ result: IntentResult; tokens: number }> {
  const lang = effectiveLanguage(driver, body);
  const sys = buildExtractionPrompt(lang);
  const user = `Driver name: ${driver.name}\nMessage: "${body}"`;

  const response = await getOpenAI().chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: user },
    ],
    max_tokens: 300,
    temperature: 0.1,
    response_format: { type: "json_object" },
  });
  const tokens = response.usage?.total_tokens || 0;
  const raw = response.choices[0]?.message?.content || "{}";
  try {
    const parsed = JSON.parse(raw) as IntentResult;
    return { result: parsed, tokens };
  } catch {
    return {
      result: { intent: "unknown", confidence: 0.2 },
      tokens,
    };
  }
}

// ============================================
// AI pass B — empathic reply
// ============================================
async function generateReply(
  driver: Driver,
  body: string,
  lang: SaathiLang,
  intent: IntentResult,
  recentTurns: Array<{ role: string; content: string }>,
  ledger: LedgerSummary,
  gaps: ProfileGaps,
): Promise<{ text: string; tokens: number }> {
  const facts: string[] = [];
  if (intent.trip?.fareInr) facts.push(`Driver just logged a trip of ₹${intent.trip.fareInr}.`);
  if (intent.expense) facts.push(`Driver just logged ${intent.expense.bucket}${intent.expense.subcategory ? " (" + intent.expense.subcategory + ")" : ""} expense of ₹${intent.expense.amountInr}.`);
  if (intent.notesForCoach) facts.push(intent.notesForCoach);

  // Always inject the running ledger so the coach can answer
  // "aaj kitna kamaya / kharcha" with real totals (not last entry).
  const todayNet = ledger.todayEarn - ledger.todayExp;
  const yNet = ledger.yesterdayEarn - ledger.yesterdayExp;
  const weekNet = ledger.weekEarn - ledger.weekExp;
  facts.push(
    `Ledger (from driver's own logs, source of truth — use these numbers when asked about totals/earnings/expenses, do NOT invent or echo last chat entry):\n` +
      `  • Today: ${ledger.todayTrips} trips, earnings ₹${ledger.todayEarn}, expenses ₹${ledger.todayExp}, net ₹${todayNet}\n` +
      `  • Yesterday (kal): ${ledger.yesterdayTrips} trips, earnings ₹${ledger.yesterdayEarn}, expenses ₹${ledger.yesterdayExp}, net ₹${yNet}\n` +
      `  • Last 7 days: ${ledger.weekTrips} trips, earnings ₹${ledger.weekEarn}, expenses ₹${ledger.weekExp}, net ₹${weekNet}`,
  );

  // Surface what we already know about the driver, so the AI doesn't ask
  // again and uses the name / vehicle / city naturally.
  if (gaps.knownFacts.length > 0) {
    facts.push(`What you already know about this driver:\n  • ${gaps.knownFacts.join("\n  • ")}`);
  }

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPromptFor(lang) },
  ];
  if (facts.length > 0) {
    messages.push({
      role: "system",
      content: `Context for this turn:\n- ${facts.join("\n- ")}`,
    });
  }

  // Soft, voluntary nudge (max once every 5 turns, rotated). The AI is told
  // it MAY weave the topic in if it feels natural; it MUST NOT make this the
  // whole reply, and it MUST NOT use a form/quiz tone. If the driver's
  // current message needs a direct answer (a number, a worry), answer that
  // FIRST — the nudge is optional flavour at the end, never the headline.
  if (gaps.nudgeNow) {
    messages.push({
      role: "system",
      content:
        `Optional, soft nudge for this turn (only if it fits naturally, else ignore):\n` +
        `  Topic: ${gaps.nudgeNow.key}\n` +
        `  Hint: ${gaps.nudgeNow.hint}\n\n` +
        `Rules for nudges:\n` +
        `  • Never start the reply with the nudge — answer the driver's actual message first.\n` +
        `  • Maximum ONE short line about the topic, framed as elder-brother curiosity, not a question form.\n` +
        `  • If the driver is stressed, exhausted or asking something specific, SKIP the nudge entirely this turn.\n` +
        `  • Never sell, never quote a product, never promise a scheme. Pure care.\n` +
        `  • Driver can ignore — we will try a different topic next time.`,
    });
  }

  // Replay last few turns for continuity (oldest first)
  for (const turn of recentTurns.slice().reverse()) {
    messages.push({
      role: turn.role === "coach" ? "assistant" : "user",
      content: turn.content,
    });
  }
  messages.push({ role: "user", content: body });

  const response = await getOpenAI().chat.completions.create({
    model: "gpt-4o-mini",
    messages,
    max_tokens: 220,
    temperature: 0.7,
  });
  const text = response.choices[0]?.message?.content?.trim() || "";
  return { text, tokens: response.usage?.total_tokens || 0 };
}

// ============================================
// Persist extracted trips / expenses
// ============================================
async function persistExtractedTrip(driver: Driver, t: ExtractedTrip, sourceMsgId: string) {
  if (!t || (!t.fareInr && !t.distanceKm)) return;
  try {
    await db.insert(driverPersonalTrips).values({
      driverId: driver.id,
      date: new Date(),
      earnings: t.fareInr ? String(t.fareInr) : null,
      distanceKm: t.distanceKm ? String(t.distanceKm) : null,
      notes: t.notes || null,
      source: "whatsapp_saathi",
      sourceMessageId: sourceMsgId,
    });
  } catch (e: any) {
    console.warn("[Saathi] persistExtractedTrip skipped:", e?.message || e);
  }
}

async function persistExtractedExpense(
  driver: Driver,
  x: ExtractedExpense,
  sourceMsgId: string,
): Promise<KharchaInsight | null> {
  if (!x || !x.amountInr) return null;
  // Normalise bucket — the extractor MIGHT slip and emit a legacy category
  // string in the bucket field (e.g. "repair"). Map it back to a bucket.
  const bucket: ExpenseBucket = (
    x.bucket && ["fuel", "vehicle", "compliance", "daily", "finance", "other"].includes(x.bucket)
      ? x.bucket
      : categoryToBucket(x.bucket as any)
  ) as ExpenseBucket;
  const sub = (x.subcategory || "").trim() || null;
  // For app legacy compatibility we keep filling `category` too. Use the
  // subcategory if it looks like one of the legacy app values, else fall back
  // to the bucket name.
  const legacyCategoryAliases = [
    "fuel","diesel","petrol","cng","toll","parking","food","tea",
    "repair","maintenance","carwash","tyre","service",
    "rc","insurance","puc","permit","fine","challan",
    "emi","rent","loan","other",
  ];
  const subLower = sub?.toLowerCase();
  const legacyCategory = subLower && legacyCategoryAliases.includes(subLower) ? subLower : bucket;
  const conf = typeof x.confidence === "number" ? Math.max(0, Math.min(1, x.confidence)) : null;
  try {
    await db.insert(driverExpenses).values({
      driverId: driver.id,
      date: new Date(),
      category: legacyCategory,
      bucket,
      subcategory: sub,
      categoryConfidence: conf != null ? conf.toFixed(2) : null,
      amount: String(x.amountInr),
      description: x.notes || null,
      sourceChannel: "whatsapp_saathi",
      sourceMessageId: sourceMsgId,
    });
  } catch (e: any) {
    console.warn("[Saathi] persistExtractedExpense skipped:", e?.message || e);
    return null;
  }
  // Build a peer/personal/KB insight (best-effort; never throws to caller).
  try {
    const lang = (driver.preferredLanguage as SaathiLang) || "hi";
    return await buildKharchaInsight(driver, bucket, x.amountInr, x.notes || sub || null, lang);
  } catch (e: any) {
    console.warn("[Saathi] buildKharchaInsight failed:", e?.message || e);
    return null;
  }
}

// Today's running total for a single bucket (after the just-inserted expense).
// Used by the confirm-by-mirroring ack so the driver sees "today's fuel: ₹850".
async function loadTodayBucketTotal(driverId: string, bucket: ExpenseBucket): Promise<number> {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  try {
    const [row] = await db
      .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
      .from(driverExpenses)
      .where(
        and(
          eq(driverExpenses.driverId, driverId),
          gte(driverExpenses.date, startOfToday),
          eq(driverExpenses.bucket, bucket),
        ),
      );
    return Number(row?.exp || 0);
  } catch {
    return 0;
  }
}

// ============================================
// Recent context
// ============================================
async function loadRecentTurns(driverId: string, limit = 6) {
  const rows = await db
    .select({ role: coachMessages.role, content: coachMessages.content })
    .from(coachMessages)
    .where(eq(coachMessages.driverId, driverId))
    .orderBy(desc(coachMessages.createdAt))
    .limit(limit);
  return rows;
}

// ============================================
// Ledger summary (per-driver running totals)
// ============================================
// Returns earnings + expense aggregates over today and the last 7 days so the
// AI can answer "aaj kitna kamaya?" / "is hafte kitna kharcha?" with real
// numbers from driver_personal_trips + driver_expenses (NOT from chat history).
interface LedgerSummary {
  todayEarn: number;
  todayExp: number;
  todayTrips: number;
  yesterdayEarn: number;
  yesterdayExp: number;
  yesterdayTrips: number;
  weekEarn: number;
  weekExp: number;
  weekTrips: number;
}

async function loadLedgerSummary(driverId: string): Promise<LedgerSummary> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfYesterday = new Date(startOfToday.getTime() - 24 * 60 * 60 * 1000);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const [todayTripRow] = await db
    .select({
      earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text`,
      cnt: sql<string>`COUNT(*)::text`,
    })
    .from(driverPersonalTrips)
    .where(
      and(
        eq(driverPersonalTrips.driverId, driverId),
        gte(driverPersonalTrips.date, startOfToday),
      ),
    );
  const [weekTripRow] = await db
    .select({
      earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text`,
      cnt: sql<string>`COUNT(*)::text`,
    })
    .from(driverPersonalTrips)
    .where(
      and(
        eq(driverPersonalTrips.driverId, driverId),
        gte(driverPersonalTrips.date, sevenDaysAgo),
      ),
    );
  const [todayExpRow] = await db
    .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
    .from(driverExpenses)
    .where(
      and(eq(driverExpenses.driverId, driverId), gte(driverExpenses.date, startOfToday)),
    );
  const [weekExpRow] = await db
    .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
    .from(driverExpenses)
    .where(
      and(eq(driverExpenses.driverId, driverId), gte(driverExpenses.date, sevenDaysAgo)),
    );

  // Yesterday: try precomputed driver_daily_state row first (populated by
  // 00:45 IST cron). Fall back to live aggregation if missing or partial —
  // this keeps "kal kitna kamaya" correct even on first deploy / new drivers.
  const yIsoDate = startOfYesterday.toISOString().slice(0, 10);
  const [precomputed] = await db
    .select({
      earn: driverDailyState.totalEarnings,
      exp: driverDailyState.totalExpenses,
    })
    .from(driverDailyState)
    .where(
      and(
        eq(driverDailyState.driverId, driverId),
        sql`${driverDailyState.date} = ${yIsoDate}::date`,
      ),
    )
    .limit(1);

  let yEarn = precomputed?.earn != null ? Number(precomputed.earn) : null;
  let yExp = precomputed?.exp != null ? Number(precomputed.exp) : null;

  if (yEarn == null) {
    const [row] = await db
      .select({ earn: sql<string>`COALESCE(SUM(${driverPersonalTrips.earnings}),0)::text` })
      .from(driverPersonalTrips)
      .where(
        and(
          eq(driverPersonalTrips.driverId, driverId),
          gte(driverPersonalTrips.date, startOfYesterday),
          sql`${driverPersonalTrips.date} < ${startOfToday}`,
        ),
      );
    yEarn = Number(row?.earn || 0);
  }
  if (yExp == null) {
    const [row] = await db
      .select({ exp: sql<string>`COALESCE(SUM(${driverExpenses.amount}),0)::text` })
      .from(driverExpenses)
      .where(
        and(
          eq(driverExpenses.driverId, driverId),
          gte(driverExpenses.date, startOfYesterday),
          sql`${driverExpenses.date} < ${startOfToday}`,
        ),
      );
    yExp = Number(row?.exp || 0);
  }
  const [yTripCnt] = await db
    .select({ cnt: sql<string>`COUNT(*)::text` })
    .from(driverPersonalTrips)
    .where(
      and(
        eq(driverPersonalTrips.driverId, driverId),
        gte(driverPersonalTrips.date, startOfYesterday),
        sql`${driverPersonalTrips.date} < ${startOfToday}`,
      ),
    );

  return {
    todayEarn: Number(todayTripRow?.earn || 0),
    todayTrips: Number(todayTripRow?.cnt || 0),
    todayExp: Number(todayExpRow?.exp || 0),
    yesterdayEarn: yEarn,
    yesterdayExp: yExp,
    yesterdayTrips: Number(yTripCnt?.cnt || 0),
    weekEarn: Number(weekTripRow?.earn || 0),
    weekTrips: Number(weekTripRow?.cnt || 0),
    weekExp: Number(weekExpRow?.exp || 0),
  };
}

// ============================================
// Profile gaps — what we still don't know about the driver.
// ============================================
// The bot is positioned as an "elder brother" who genuinely cares about the
// driver's life — not a sales funnel. So we never ask a quiz of questions.
// Instead we maintain a list of "things we still don't know" and tell the AI
// to weave ONE soft, voluntary nudge into a reply roughly once every several
// turns when it feels natural. The driver can ignore it; we'll try a different
// gap later. All facts live in driver_memory (category + content).
//
// Gap categories (matches driver_memory.category values we insert):
//   rc_uploaded       — RC photo received & stored in driver_documents
//   vehicle_owner     — owns the vehicle vs rented vs driving for fleet
//   home_origin       — village / hometown ("gaon")
//   family            — wife / kids / parents / dependents
//   life_goal         — own house, kids' school, own car, retire by X
//   health            — health insurance / regular checkup / smoking
//   savings_target    — monthly target / piggy-bank goal
//
// Order in NUDGE_ORDER controls priority — earlier = nudged first (RC first
// because it unlocks insurance reminders).

const NUDGE_ORDER: Array<{
  key: string;
  // Short hint shown to the AI describing what the driver might share.
  hint: string;
}> = [
  {
    key: "rc_uploaded",
    hint:
      "RC photo (vehicle registration certificate). Frame: 'tu bhejega toh main expiry/insurance/PUC ka reminder de paunga, bhul bhi gaya toh challan se bach jayega.' Driver sends a photo or PDF of RC.",
  },
  {
    key: "vehicle_owner",
    hint:
      "Whether the driver owns the vehicle, rents it daily/monthly, or drives for a fleet/owner. No judgement either way; we just want to give better advice (e.g. EMI vs daily-rent math).",
  },
  {
    key: "home_origin",
    hint:
      "Hometown / village (gaon). Frame: 'tera gaon kahan hai bhai? mera bhi <region> side hai' — pure curiosity, like brothers chatting.",
  },
  {
    key: "family",
    hint:
      "Family at home — wife, kids' ages, parents. Frame: 'ghar pe kaun kaun hai?' once driver has shared a bit about his day. Never push.",
  },
  {
    key: "life_goal",
    hint:
      "One real dream — own house, kids' school, own taxi, retire to village by 50. Frame: 'agle 5 saal mein kya plan hai bhai? main usi ke hisaab se savings track karunga.'",
  },
  {
    key: "health",
    hint:
      "Health — does he have health insurance, last checkup, BP/sugar, smoking/drinking. Frame: 'apna khayal rakh raha hai? long shifts mein BP check karwana zaroori hai.' Pure care, NEVER pitch insurance.",
  },
  {
    key: "savings_target",
    hint:
      "Monthly savings target — what he wants to put aside even after expenses. Frame: 'har mahine kitna bachana chahta hai? main net dikhata rahunga.'",
  },
];

interface ProfileGaps {
  knownFacts: string[];          // formatted memory facts (Name: X, Vehicle: auto, ...)
  missing: Array<{ key: string; hint: string }>;
  // Whether to actually surface a nudge this turn (cooldown-aware).
  nudgeNow: { key: string; hint: string } | null;
}

async function loadProfileGaps(driverId: string, totalTurns: number): Promise<ProfileGaps> {
  const facts = await db
    .select({ category: driverMemory.category, content: driverMemory.content })
    .from(driverMemory)
    .where(eq(driverMemory.driverId, driverId));

  const has = new Set<string>();
  const knownFacts: string[] = [];
  for (const f of facts) {
    knownFacts.push(`${f.category}: ${f.content}`);
    if (f.category === "rc_uploaded") has.add("rc_uploaded");
    // We use lowercased content prefix to detect what we've already learned.
    const c = (f.content || "").toLowerCase();
    if (c.startsWith("vehicle:") || f.category === "vehicle_owner") has.add("vehicle_owner");
    if (f.category === "home_origin" || c.includes("gaon") || c.includes("hometown")) has.add("home_origin");
    if (f.category === "family") has.add("family");
    if (f.category === "life_goal") has.add("life_goal");
    if (f.category === "health") has.add("health");
    if (f.category === "savings_target") has.add("savings_target");
  }

  const missing = NUDGE_ORDER.filter((n) => !has.has(n.key));

  // Cooldown: only inject a nudge every Nth turn (deterministic, no extra DB).
  // Skip the very first 4 turns (still settling in after onboarding); after
  // that, surface a nudge roughly every 5th turn. Rotate through the missing
  // list so we don't hammer the same one.
  let nudgeNow: { key: string; hint: string } | null = null;
  if (missing.length > 0 && totalTurns >= 4 && totalTurns % 5 === 0) {
    nudgeNow = missing[Math.floor(totalTurns / 5) % missing.length];
  }

  return { knownFacts, missing, nudgeNow };
}

async function countDriverTurns(driverId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<string>`COUNT(*)::text` })
    .from(coachMessages)
    .where(and(eq(coachMessages.driverId, driverId), eq(coachMessages.role, "driver")));
  return Number(row?.n || 0);
}

// ============================================
// Inbound media (RC / photo / document)
// ============================================
// When the driver sends a photo or a document we:
//   1. Persist the file to R2 (so it's never lost).
//   2. Run a cheap gpt-4o-mini vision classifier (saathiImageClassifier) to
//      figure out what it actually is — RC, insurance, fuel bill, parts
//      bill, food bill, selfie, etc. — and pull structured fields.
//   3. For vehicle documents (rc / insurance / puc / license) → write a
//      driver_documents row with aiExtractedData (reg no, expiry, etc.).
//   4. For expense receipts (fuel / parts / food / toll) with a parseable
//      amount → write a driver_expenses row, bucketed to the 6-bucket
//      taxonomy. The classifier never auto-promises anything; the bot
//      layer's system prompt is responsible for asking the driver to
//      confirm before committing to reminders.
async function persistInboundMedia(
  driver: Driver,
  msg: InboundMessage,
  organizationId: string,
): Promise<{
  documentType: string;
  classification: ImageClassification | null;
  expenseLogged: { amount: number; bucket: ExpenseBucket; subcategory: string | null } | null;
  documentId: string | null;
} | null> {
  if (!msg.mediaId) return null;
  try {
    const buf = await downloadMetaMediaBuffer(organizationId, msg.mediaId);
    if (!buf || buf.length === 0) {
      console.warn("[Saathi] media download empty for", msg.mediaId);
      return null;
    }
    if (!fileStorage.isConfigured()) {
      console.warn("[Saathi] R2 not configured; cannot store driver document");
      return null;
    }

    // ---- 1. Caption hint (cheapest signal, may be wrong) ----
    const caption = (msg.body || "").toLowerCase();
    let captionHint: SaathiImageType | null = null;
    if (/\brc\b|registration|आर ?सी|ರಿಜಿಸ್ಟ್ರೇಶನ್/i.test(caption)) captionHint = "rc";
    else if (/\bdl\b|license|licence|लाइसेंस|ಲೈಸೆನ್ಸ್/i.test(caption)) captionHint = "license";
    else if (/insurance|बीमा|ವಿಮೆ/i.test(caption)) captionHint = "insurance";
    else if (/puc|pollution|पीयूसी/i.test(caption)) captionHint = "puc";

    // ---- 2. Vision classifier — single cheap call ----
    // Skip if we're over the daily cost cap for this driver. Classifier is
    // ~₹0.10/call so cheap, but cap still applies.
    let classification: ImageClassification | null = null;
    if (msg.type === "image") {
      const spent = await getTodaySpendInr(driver.id);
      if (spent < DAILY_COST_CAP_INR) {
        try {
          classification = await classifyImage(
            buf,
            msg.mediaMimeType || "image/jpeg",
            msg.body || null,
          );
        } catch (e: any) {
          console.error("[Saathi] classifyImage failed:", e?.message || e);
        }
      } else {
        console.log(`[Saathi] skipping classifyImage — daily cap reached for ${driver.id}`);
      }
    }

    // ---- 3. Decide final type. Trust the classifier when confident; fall
    //         back to caption hint; else "photo". ----
    let imageType: SaathiImageType =
      (classification && classification.confidence >= 0.55 && classification.type !== "unknown")
        ? classification.type
        : (captionHint ?? "unknown");

    // ---- 4. R2 upload ----
    const docType = toDriverDocumentType(imageType) ?? "photo";
    const ext =
      msg.type === "document"
        ? (msg.mediaFilename?.split(".").pop() || "pdf")
        : "jpg";
    const fileName = `${docType}-${Date.now()}.${ext}`;
    const contentType =
      msg.mediaMimeType || (msg.type === "document" ? "application/pdf" : "image/jpeg");
    const stored = await fileStorage.uploadFile(
      buf,
      fileName,
      `driver-documents/${driver.id}`,
      contentType,
    );

    // ---- 5. Persist vehicle docs (rc / insurance / puc / license) ----
    let documentId: string | null = null;
    if (toDriverDocumentType(imageType)) {
      const inserted = await db.insert(driverDocuments).values({
        driverId: driver.id,
        documentType: docType,
        fileName,
        fileUrl: stored.url,
        fileSize: stored.size,
        status: "pending",
        sourceChannel: "whatsapp_saathi",
        sourceMessageId: msg.messageId,
        aiExtractedData: classification?.fields ?? null,
      }).returning({ id: driverDocuments.id });
      documentId = inserted[0]?.id ?? null;
      // Memory-tag so the persona doesn't keep nagging for the same doc.
      // We tag only when we're reasonably sure (>= 0.55) — the system
      // prompt still requires the bot to ASK the driver to confirm.
      if (imageType === "rc") {
        try {
          await db.insert(driverMemory).values({
            driverId: driver.id,
            category: "rc_uploaded",
            content: stored.key,
            confidence: "1.00",
          });
        } catch {}
      }
    } else if (msg.type === "document" || imageType !== "unknown") {
      // Non-vehicle doc / generic photo: still keep the file so we don't
      // lose data. documentType="photo" makes it visible in the app docs
      // list; aiExtractedData carries whatever the classifier pulled.
      const inserted = await db.insert(driverDocuments).values({
        driverId: driver.id,
        documentType: "photo",
        fileName,
        fileUrl: stored.url,
        fileSize: stored.size,
        status: "pending",
        sourceChannel: "whatsapp_saathi",
        sourceMessageId: msg.messageId,
        aiExtractedData: classification
          ? { type: classification.type, confidence: classification.confidence, fields: classification.fields }
          : null,
      }).returning({ id: driverDocuments.id });
      documentId = inserted[0]?.id ?? null;
    }

    // ---- 6. Auto-log expense receipts when amount is parseable ----
    // Threshold 0.55 (not 0.6): handwritten kachcha bills frequently land at
    // 0.55-0.65 even when the total is read correctly, because line items
    // are scribbled. We trust the total and let the persona ack it; the
    // driver can always say "nahi ₹X tha" to correct.
    let expenseLogged:
      | { amount: number; bucket: ExpenseBucket; subcategory: string | null }
      | null = null;
    if (
      classification &&
      classification.confidence >= 0.55 &&
      isExpenseReceipt(classification.type)
    ) {
      const amount = Number(classification.fields?.total);
      if (Number.isFinite(amount) && amount > 0) {
        const { category, subcategory } = receiptToCategory(
          classification.type,
          classification.fields,
        );
        const bucket = categoryToBucket(category);
        const dateRaw = classification.fields?.date;
        const expenseDate =
          typeof dateRaw === "string" && /^\d{4}-\d{2}-\d{2}/.test(dateRaw)
            ? new Date(dateRaw)
            : new Date();
        try {
          await db.insert(driverExpenses).values({
            driverId: driver.id,
            date: expenseDate,
            category,
            bucket,
            subcategory,
            categoryConfidence: classification.confidence.toFixed(2),
            amount: amount.toFixed(2),
            description: classification.summary || null,
            receiptUrl: stored.url,
            aiExtractedData: classification.fields,
            sourceChannel: "whatsapp_saathi",
            sourceMessageId: msg.messageId,
          });
          expenseLogged = { amount, bucket, subcategory };
        } catch (e: any) {
          console.error("[Saathi] expense insert failed:", e?.message || e);
        }
      }
    }

    return { documentType: docType, classification, expenseLogged, documentId };
  } catch (e: any) {
    console.error("[Saathi] persistInboundMedia failed:", e?.message || e);
    return null;
  }
}

// Map classifier image type → existing driverExpenses category + subcategory.
function receiptToCategory(
  t: SaathiImageType,
  fields: Record<string, any>,
): { category: string; subcategory: string | null } {
  switch (t) {
    case "fuel_bill": {
      const ft = String(fields?.fuelType || "").toLowerCase();
      if (ft === "petrol" || ft === "diesel" || ft === "cng") {
        return { category: ft, subcategory: ft };
      }
      return { category: "fuel", subcategory: null };
    }
    case "parts_bill":
      return { category: "maintenance", subcategory: "parts" };
    case "food_bill":
      return { category: "food", subcategory: null };
    case "toll_receipt":
      return { category: "toll", subcategory: null };
    case "emi_receipt":
      // Payment screenshots (GPay, PhonePe, EMI receipts)
      return { category: "emi", subcategory: "payment" };
    default:
      return { category: "other", subcategory: null };
  }
}

// ============================================
// Trip-screenshot OCR (gpt-4o vision)
// ============================================
// Drivers run multiple platforms (Ola/Uber/Rapido/InDrive/Porter/...). Manual
// log entry is friction; if they just forward the platform's daily-summary
// screenshot we read it via vision and ask "haan/nahi" before persisting.
//
// Returns the wamid of our reply if we handled the image (caller should NOT
// run further AI on it). Returns null if we did not handle (caller falls
// through to persistInboundMedia + normal pipeline).
const TRIP_OCR_MIN_CONFIDENCE = 0.6;

async function tryHandleTripScreenshot(
  driver: Driver,
  msg: InboundMessage,
  organizationId: string,
  opts?: { force?: boolean },
): Promise<string | null> {
  if (msg.type !== "image" || !msg.mediaId) return null;
  const caption = (msg.body || "").trim();

  // Only run OCR when the caption hints at a trip/earnings screenshot OR the
  // image classifier already flagged this as a trip_screenshot / handwritten
  // diary (force=true). A blank caption could be anything (selfie, RC, random
  // photo) so we don't burn a vision call by default.
  if (!opts?.force && !isLikelyTripScreenshot(caption)) return null;

  const lang: SaathiLang =
    (driver.preferredLanguage as SaathiLang) || detectLanguage(caption) || "hi";

  // Daily caps — both the global cost cap and the OCR-call count.
  const spent = await getTodaySpendInr(driver.id);
  if (spent >= DAILY_COST_CAP_INR) {
    return await sendAndLog(driver, organizationId, RATE_LIMIT_MSG[lang], "rule-based", 0);
  }
  const callsToday = await ocrCallsToday(driver.id);
  if (callsToday >= OCR_DAILY_CAP) {
    return await sendAndLog(driver, organizationId, renderCapHit(lang), "rule-based", 0);
  }

  // Persist inbound now (before vision call) so the message is on record.
  await persistInbound(driver, msg, undefined);

  // Download + OCR.
  let buf: Buffer | null = null;
  try {
    buf = await downloadMetaMediaBuffer(organizationId, msg.mediaId);
  } catch (e: any) {
    console.error("[Saathi-OCR] media download failed:", e?.message || e);
  }
  if (!buf || buf.length === 0) {
    return await sendAndLog(driver, organizationId, renderLowConfidence(lang, {} as TripOcrResult), "rule-based", 0);
  }

  const ocr = await extractTripFromImage(buf, msg.mediaMimeType || "image/jpeg", caption);

  // Always log the cost on the bot's reply (so the cap is enforced even on
  // misses). If parse failed entirely → ask driver to type.
  if (!ocr.result || ocr.result.confidence < TRIP_OCR_MIN_CONFIDENCE) {
    const wamid = await sendOcrPrompt(
      driver,
      organizationId,
      renderLowConfidence(lang, ocr.result || ({} as TripOcrResult)),
      ocr.tokens,
      ocr.costInr,
      null,
      msg.messageId,
    );
    return wamid;
  }

  // High enough confidence — ask driver to confirm.
  const text = renderConfirmation(lang, ocr.result);
  return await sendOcrPrompt(
    driver,
    organizationId,
    text,
    ocr.tokens,
    ocr.costInr,
    ocr.result,
    msg.messageId,
  );
}

/**
 * Send an OCR-related reply and persist it with `metadata.ocr` so:
 *   1. ocrCallsToday() can count the spend, and
 *   2. tryResolvePendingOcr() can find the pending confirmation.
 */
async function sendOcrPrompt(
  driver: Driver,
  organizationId: string,
  text: string,
  tokens: number,
  costInr: number,
  pending: TripOcrResult | null,
  sourceMessageId: string,
): Promise<string | null> {
  let wamid: string | null = null;
  try {
    const r = await sendWhatsappMessage(organizationId, {
      to: driver.phoneNumber,
      type: "text",
      body: text,
    });
    wamid = r.messageId || null;
  } catch (e) {
    console.error("[Saathi-OCR] send failed:", e);
  }
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content: text,
    source: "whatsapp",
    whatsappMessageId: wamid || null,
    model: "gpt-4o",
    tokensCost: costInr.toFixed(4),
    metadata: {
      ocr: {
        sourceMessageId,
        confidence: pending?.confidence ?? 0,
        pending: pending ? { ...pending, sourceMessageId } : null,
      },
    } as any,
  });
  if (tokens > 0) {
    await db.insert(aiUsageEvents).values({
      driverId: driver.id,
      eventType: "coach_chat",
      model: "gpt-4o",
      apiTokensUsed: tokens,
      tokensConsumed: 1,
    });
  }
  return wamid;
}

/**
 * If the most recent coach message holds a pending OCR confirmation and the
 * driver replied haan/nahi within 30 minutes, persist or discard the trip and
 * return our follow-up wamid. Otherwise returns null.
 */
async function tryResolvePendingOcr(
  driver: Driver,
  text: string,
  organizationId: string,
  lang: SaathiLang,
): Promise<string | null> {
  if (!text) return null;
  if (!isAffirmation(text) && !isDenial(text)) return null;

  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const [last] = await db
    .select()
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driver.id),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, cutoff),
        sql`${coachMessages.metadata}->'ocr'->'pending' IS NOT NULL`,
      ),
    )
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!last) return null;

  const pending = ((last.metadata as any)?.ocr?.pending || null) as
    | (TripOcrResult & { sourceMessageId: string })
    | null;
  if (!pending) return null;

  // Mark the pending entry resolved so we don't re-process on subsequent yes/no.
  const resolvedMeta = {
    ...((last.metadata as any) || {}),
    ocr: { ...((last.metadata as any)?.ocr || {}), pending: null, resolved: true },
  };
  await db.update(coachMessages).set({ metadata: resolvedMeta as any }).where(eq(coachMessages.id, last.id));

  if (isDenial(text)) {
    const reply =
      lang === "hi"
        ? `ठीक है भाई, छोड़ दिया। तू खुद बता दे — कितने trips, कितने पैसे?`
        : lang === "kn"
        ? `ಸರಿ ಅಣ್ಣಾ, ಬಿಟ್ಟೆ. ನೀನೇ ಹೇಳು — ಎಷ್ಟು trips, ಎಷ್ಟು ಪೈಸೆ?`
        : `Ok bhai, skipped. Tell me yourself — how many trips, how much earned?`;
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  // Affirmation — insert into driverPersonalTrips
  let tripInserted = false;
  try {
    const date = pending.reportDate ? new Date(pending.reportDate) : new Date();
    // Only create a trip row if we actually got trip-shaped data. Pure
    // expense-only diary pages (rare but possible) skip this insert.
    const hasTripData =
      pending.tripCount != null ||
      pending.grossEarnings != null ||
      pending.netEarnings != null ||
      pending.onlineHours != null ||
      pending.distanceKm != null;
    if (hasTripData) {
      await db.insert(driverPersonalTrips).values({
        driverId: driver.id,
        date,
        platform: pending.platform === "unknown" ? null : pending.platform,
        platformLabel: pending.platformLabel || null,
        tripCount: pending.tripCount ?? null,
        earnings: pending.grossEarnings != null ? String(pending.grossEarnings) : null,
        commissionAmount: pending.commission != null ? String(pending.commission) : null,
        netEarnings: pending.netEarnings != null ? String(pending.netEarnings) : null,
        incentives: pending.incentives != null ? String(pending.incentives) : null,
        onlineHours: pending.onlineHours != null ? String(pending.onlineHours) : null,
        distanceKm: pending.distanceKm != null ? String(pending.distanceKm) : null,
        source: "whatsapp_saathi",
        sourceMessageId: pending.sourceMessageId,
        aiExtractedData: { model: "gpt-4o", confidence: pending.confidence, raw: pending } as any,
      });
      tripInserted = true;
    }
  } catch (e: any) {
    console.error("[Saathi-OCR] insert trip failed:", e?.message || e);
    const reply =
      lang === "hi"
        ? `भाई, save करते वक्त दिक्कत आई — दोबारा try कर।`
        : lang === "kn"
        ? `ಅಣ್ಣಾ, save ಮಾಡುವಾಗ ಸಮಸ್ಯೆ ಆಯ್ತು — ಮತ್ತೊಮ್ಮೆ try ಮಾಡು.`
        : `Bhai, save mein dikkat — try again.`;
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  // Also log any expenses present on the same image (handwritten diary
  // pages routinely mix trip rows + kharcha rows).
  let expensesInserted = 0;
  let expensesTotal = 0;
  if (Array.isArray(pending.expenses) && pending.expenses.length > 0) {
    const expDate = pending.reportDate ? new Date(pending.reportDate) : new Date();
    for (const e of pending.expenses) {
      try {
        const bucket = categoryToBucket(e.category);
        await db.insert(driverExpenses).values({
          driverId: driver.id,
          date: expDate,
          category: e.category,
          bucket,
          subcategory: null,
          categoryConfidence: pending.confidence.toFixed(2),
          amount: e.amount.toFixed(2),
          description: e.note || `from diary photo`,
          receiptUrl: null,
          aiExtractedData: { model: "gpt-4o", source: "trip_ocr_diary", raw: e } as any,
          sourceChannel: "whatsapp_saathi",
          sourceMessageId: pending.sourceMessageId,
        });
        expensesInserted += 1;
        expensesTotal += e.amount;
      } catch (err: any) {
        console.error("[Saathi-OCR] insert diary expense failed:", err?.message || err);
      }
    }
  }

  const earn = pending.netEarnings ?? pending.grossEarnings;
  const earnStr = earn != null ? `₹${earn.toLocaleString("en-IN")}` : "";
  const expSuffix =
    expensesInserted > 0
      ? ` + ${expensesInserted} kharcha (₹${Math.round(expensesTotal).toLocaleString("en-IN")})`
      : "";
  const tripPrefix = tripInserted
    ? `${pending.platformLabel} ${pending.tripCount ?? ""} trips ${earnStr}`.trim()
    : "";
  const body = tripPrefix
    ? `${tripPrefix}${expSuffix}`
    : expensesInserted > 0
    ? `${expensesInserted} kharcha entries (₹${Math.round(expensesTotal).toLocaleString("en-IN")})`
    : `${pending.platformLabel}`;
  const reply =
    lang === "hi"
      ? `हो गया भाई — ${body} log कर दिया।`
      : lang === "kn"
      ? `ಆಯ್ತು ಅಣ್ಣಾ — ${body} log ಆಯ್ತು.`
      : `Done bhai — ${body} logged.`;
  return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
}

// ============================================
// Vehicle-doc confirmation flow
// ============================================
// When the classifier returns a high-confidence rc / insurance / puc /
// license, we DO NOT let the LLM speak first. Instead we send a
// deterministic "is this <type> for <regNo>, expiry <date>?" prompt and
// stash a pending row in coach_messages.metadata.docConfirm. The driver's
// next haan/nahi resolves it: confirmation flips driverDocuments.status to
// approved and stamps aiExtractedData.driverConfirmedAt; denial flags it
// so the doc isn't used downstream and asks the driver what it really
// was. This is the trust spine — Saathi never promises a reminder until
// the driver has confirmed AND we have an expiry.

function renderDocConfirmation(
  lang: SaathiLang,
  type: SaathiImageType,
  fields: Record<string, any>,
): string {
  const label = imageTypeLabel(type);
  const reg = fields?.regNo ? String(fields.regNo).toUpperCase() : null;
  const exp = fields?.expiry || fields?.rcExpiry || fields?.insuranceExpiry || fields?.pucExpiry || fields?.licenseExpiry || null;
  const lines: string[] = [];
  if (lang === "hi") {
    lines.push(`Photo dekha bhai — lagta hai ${label} hai.`);
    if (reg) lines.push(`Number: ${reg}`);
    if (exp) lines.push(`Expiry: ${exp}`);
    lines.push(`Sahi hai? haan ya nahi bata de.`);
  } else if (lang === "kn") {
    lines.push(`Photo nodide anna — ${label} thara kaanutte.`);
    if (reg) lines.push(`Number: ${reg}`);
    if (exp) lines.push(`Expiry: ${exp}`);
    lines.push(`Sariya? haan athava illa heli.`);
  } else {
    lines.push(`Saw the photo — looks like ${label}.`);
    if (reg) lines.push(`Number: ${reg}`);
    if (exp) lines.push(`Expiry: ${exp}`);
    lines.push(`Correct? haan or nahi.`);
  }
  return lines.join("\n");
}

async function sendDocConfirmPrompt(
  driver: Driver,
  organizationId: string,
  lang: SaathiLang,
  documentId: string,
  classification: ImageClassification,
  sourceMessageId: string,
): Promise<string | null> {
  const text = renderDocConfirmation(lang, classification.type, classification.fields || {});
  let wamid: string | null = null;
  try {
    const r = await sendWhatsappMessage(organizationId, {
      to: driver.phoneNumber,
      type: "text",
      body: text,
    });
    wamid = r.messageId || null;
  } catch (e) {
    console.error("[Saathi-DocConfirm] send failed:", e);
  }
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content: text,
    source: "whatsapp",
    whatsappMessageId: wamid || null,
    model: "gpt-4o-mini",
    // Cost of the classifier call is logged here so the daily cap counts it.
    tokensCost: classification.costInr.toFixed(4),
    metadata: {
      docConfirm: {
        pending: {
          documentId,
          type: classification.type,
          confidence: classification.confidence,
          fields: classification.fields || {},
          sourceMessageId,
        },
      },
    } as any,
  });
  if (classification.tokens > 0) {
    await db.insert(aiUsageEvents).values({
      driverId: driver.id,
      eventType: "coach_chat",
      model: "gpt-4o-mini",
      apiTokensUsed: classification.tokens,
      tokensConsumed: 1,
    });
  }
  return wamid;
}

// ============================================
// Language picker — one-time onboarding nudge.
// ============================================
// Tester feedback: "Hi" is too short to lock a driver into English. So when a
// driver writes Roman text and we have NO confirmed language pref yet, send
// a 3-option picker exactly once, persist a pending marker in
// coachMessages.metadata.langPicker.pending, and resolve on the next inbound.
// Hindi/Kannada script bypasses the picker entirely (script wins).
const LANG_PICKER_MSG =
  "Namaste 🙏 / ನಮಸ್ಕಾರ / Hi\n\n" +
  "Bhasha chuniye / ಭಾಷೆ ಆಯ್ಕೆ ಮಾಡಿ / Pick a language:\n\n" +
  "1. हिन्दी (Hindi)\n" +
  "2. ಕನ್ನಡ (Kannada)\n" +
  "3. English\n\n" +
  "Reply 1, 2 ya 3.";

const LANG_CONFIRM_MSG: Record<SaathiLang, string> = {
  hi: "Theek hai bhai, ab hum हिन्दी mein baat karenge. 🙏",
  kn: "ಸರಿ ಅಣ್ಣ, ಇನ್ನು ಮುಂದೆ ಕನ್ನಡದಲ್ಲಿ ಮಾತಾಡೋಣ. 🙏",
  en: "Got it bhai — we'll chat in English from now on. 🙏",
};

function shouldOfferLangPicker(driver: Driver, msg: InboundMessage): boolean {
  if (msg.type !== "text") return false;
  if (!msg.body) return false;
  if (KANNADA.test(msg.body) || DEVANAGARI.test(msg.body)) return false;
  if (isLanguageConfirmed(driver)) return false;
  const prefs = (driver.onboardingPreferences as any) || {};
  if (prefs.languagePromptSent === true) return false;
  return true;
}

function parseLangPick(text: string): SaathiLang | null {
  const t = (text || "").trim().toLowerCase();
  if (!t) return null;
  if (/^1\b/.test(t) || /\bhindi\b/.test(t) || /हिन्दी|हिंदी/.test(text)) return "hi";
  if (/^2\b/.test(t) || /\bkannada\b/.test(t) || /ಕನ್ನಡ/.test(text)) return "kn";
  if (/^3\b/.test(t) || /\benglish\b/.test(t) || /\beng\b/.test(t)) return "en";
  return null;
}

async function sendLanguagePicker(
  driver: Driver,
  organizationId: string,
): Promise<string | null> {
  const sendResult = await sendWhatsappMessage(organizationId, {
    to: driver.phoneNumber,
    type: "text",
    body: LANG_PICKER_MSG,
  });
  const wamid = sendResult?.messageId || null;
  // Persist coach message with pending marker; mark languagePromptSent so we
  // never spam the picker twice.
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content: LANG_PICKER_MSG,
    source: "whatsapp",
    whatsappMessageId: wamid,
    model: "rule-based",
    tokensCost: "0",
    metadata: { langPicker: { pending: true } } as any,
  });
  const prefs = { ...((driver.onboardingPreferences as any) || {}), languagePromptSent: true };
  await db
    .update(drivers)
    .set({ onboardingPreferences: prefs as any })
    .where(eq(drivers.id, driver.id));
  (driver as any).onboardingPreferences = prefs;
  return wamid;
}

async function tryResolvePendingLangPicker(
  driver: Driver,
  text: string,
  organizationId: string,
): Promise<string | null> {
  if (!text) return null;
  const pick = parseLangPick(text);
  if (!pick) return null;

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [last] = await db
    .select()
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driver.id),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, cutoff),
        sql`${coachMessages.metadata}->'langPicker'->>'pending' = 'true'`,
      ),
    )
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!last) return null;

  const resolvedMeta = {
    ...((last.metadata as any) || {}),
    langPicker: { pending: false, resolved: true, picked: pick },
  };
  await db
    .update(coachMessages)
    .set({ metadata: resolvedMeta as any })
    .where(eq(coachMessages.id, last.id));

  const prefs = {
    ...((driver.onboardingPreferences as any) || {}),
    languageConfirmed: true,
    languagePickedAt: new Date().toISOString(),
  };
  await db
    .update(drivers)
    .set({ preferredLanguage: pick, onboardingPreferences: prefs as any })
    .where(eq(drivers.id, driver.id));
  driver.preferredLanguage = pick;
  (driver as any).onboardingPreferences = prefs;

  const wamid = await sendAndLog(driver, organizationId, LANG_CONFIRM_MSG[pick], "rule-based", 0);
  return wamid;
}

// ============================================
// Defensive amount confirmation (expenses + trips)
// ============================================
// Drivers (especially Kannada-speaking) report number-pair STT errors
// (75↔85, 65↔75, 50↔5, 30↔3, …). Even typed messages get misread on long
// inputs. Instead of guessing and silently logging the wrong amount, we
// ALWAYS ask the driver to confirm before persisting. Pattern mirrors
// tryResolvePendingDocConfirm via coach_messages.metadata.

interface PendingExpense {
  bucket: ExpenseBucket;
  subcategory: string | null;
  amountInr: number;
  notes: string | null;
  rawTranscript: string;
  sourceMessageId: string;
}

interface PendingTrip {
  fareInr: number;
  distanceKm: number | null;
  durationMin: number | null;
  notes: string | null;
  rawTranscript: string;
  sourceMessageId: string;
}

function expenseBucketLabel(bucket: ExpenseBucket, lang: SaathiLang): string {
  if (lang === "kn") {
    return bucket === "fuel" ? "ಪೆಟ್ರೋಲ್/ಡೀಸೆಲ್"
      : bucket === "vehicle" ? "ಗಾಡಿ ರಿಪೇರಿ"
      : bucket === "compliance" ? "RC/ಇನ್ಶುರೆನ್ಸ್/PUC"
      : bucket === "daily" ? "ಟೋಲ್/ಚಾ/ಊಟ"
      : bucket === "finance" ? "EMI/ಬಾಡಿಗೆ"
      : "ಖರ್ಚು";
  }
  if (lang === "hi") {
    return bucket === "fuel" ? "petrol/diesel"
      : bucket === "vehicle" ? "gaadi repair"
      : bucket === "compliance" ? "RC/insurance/PUC"
      : bucket === "daily" ? "toll/chai/khana"
      : bucket === "finance" ? "EMI/kiraya"
      : "kharcha";
  }
  return bucket;
}

async function sendExpenseConfirmPrompt(
  driver: Driver,
  organizationId: string,
  pending: PendingExpense,
  lang: SaathiLang,
): Promise<string | null> {
  const label = expenseBucketLabel(pending.bucket, lang);
  // Echo the amount in 3 forms (digits + spelled-out) so misreading is
  // impossible. We stick to the 2 confusable peers explicitly.
  const peers: Record<number, number> = {
    85: 75, 75: 85,
    65: 75, 95: 85,
    55: 65,
    50: 5, 5: 50,
    30: 3, 3: 30,
    40: 4, 4: 40,
  };
  const peer = peers[pending.amountInr];
  const ask =
    lang === "kn"
      ? `${label} ₹${pending.amountInr} ಸರಿಯಾ ಭಾಯಿ?\n\n` +
        (peer ? `(${peer} ಆಗಿದ್ರೆ — "${peer}" ಕಳಿಸು)\n` : "") +
        `haan ಅಂದ್ರೆ confirm, illa ಅಂದ್ರೆ correct number ಕಳಿಸು (ಉದಾ: 85).`
      : lang === "hi"
      ? `${label} ₹${pending.amountInr} sahi hai bhai?\n\n` +
        (peer ? `(agar ${peer} tha — "${peer}" bhej de)\n` : "") +
        `haan likh confirm karne ke liye, ya sahi number bhej (jaise: 85).`
      : `${label} ₹${pending.amountInr} — is that right?\n\n` +
        (peer ? `(if it was ${peer}, just send "${peer}")\n` : "") +
        `Reply yes to confirm, or send the correct number (e.g. 85).`;

  const sendResult = await sendWhatsappMessage(organizationId, {
    to: driver.phoneNumber,
    type: "text",
    body: ask,
  });
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content: ask,
    source: "whatsapp",
    whatsappMessageId: sendResult?.messageId || null,
    model: "rule-based",
    tokensCost: "0",
    metadata: {
      expenseConfirm: { pending },
    } as any,
  });
  return sendResult?.messageId || null;
}

async function tryResolvePendingExpenseConfirm(
  driver: Driver,
  text: string,
  organizationId: string,
  lang: SaathiLang,
): Promise<string | null> {
  if (!text) return null;
  const trimmed = text.trim();

  // Find a recent unresolved expense-confirm prompt from the coach.
  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const [last] = await db
    .select()
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driver.id),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, cutoff),
        sql`${coachMessages.metadata}->'expenseConfirm'->'pending' IS NOT NULL`,
      ),
    )
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!last) return null;

  const pending = ((last.metadata as any)?.expenseConfirm?.pending || null) as
    | PendingExpense
    | null;
  if (!pending) return null;

  // Three branches:
  //   1. Bare number → driver corrected the amount.
  //   2. Affirmation → log as-is.
  //   3. Denial → cancel.
  // Anything else → ignore (let the regular pipeline handle it).
  const bareNumber = trimmed.match(/^[₹रु.\s]*([0-9]{1,7})\s*(rupees?|rupaye|rupaayi|ರೂ|रु)?\s*$/i);
  let resolvedAmount: number | null = null;
  let isCancel = false;
  if (bareNumber) {
    const n = Number(bareNumber[1]);
    if (Number.isFinite(n) && n > 0) resolvedAmount = n;
  } else if (isAffirmation(trimmed)) {
    resolvedAmount = pending.amountInr;
  } else if (isDenial(trimmed)) {
    isCancel = true;
  } else {
    return null;
  }

  // Mark resolved so subsequent yes/no doesn't double-trigger.
  const resolvedMeta = {
    ...((last.metadata as any) || {}),
    expenseConfirm: {
      ...((last.metadata as any)?.expenseConfirm || {}),
      pending: null,
      resolved: true,
      resolvedAmount,
      cancelled: isCancel,
    },
  };
  await db.update(coachMessages).set({ metadata: resolvedMeta as any }).where(eq(coachMessages.id, last.id));

  if (isCancel) {
    const reply =
      lang === "kn"
        ? `ಸರಿ ಭಾಯಿ, log ಮಾಡ್ಲಿಲ್ಲ. ಸರಿ ಬಂದಾಗ ಪುನಃ ಕಳಿಸು.`
        : lang === "hi"
        ? `Theek hai bhai, log nahi kiya. Sahi number aaye to dobara bhej.`
        : `Ok bhai, didn't log. Send again when you have the right number.`;
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  if (resolvedAmount == null) return null;

  // Persist the (possibly-corrected) expense.
  let kharchaInsight: KharchaInsight | null = null;
  try {
    kharchaInsight = await persistExtractedExpense(
      driver,
      {
        bucket: pending.bucket,
        subcategory: pending.subcategory || undefined,
        amountInr: resolvedAmount,
        notes: pending.notes || undefined,
      } as ExtractedExpense,
      pending.sourceMessageId,
    );
  } catch (e: any) {
    console.error("[Saathi-ExpenseConfirm] persist failed:", e?.message || e);
  }

  const todayBucketTotal = await loadTodayBucketTotal(driver.id, pending.bucket);
  const ack = buildExpenseAck({
    bucket: pending.bucket,
    subcategory: pending.subcategory,
    amountInr: resolvedAmount,
    confidence: 0.99,
    todayBucketTotalInr: todayBucketTotal,
    lang,
  });
  const finalReply = kharchaInsight ? `${ack.text}\n\n${kharchaInsight.text}` : ack.text;
  return await sendAndLog(driver, organizationId, finalReply, "rule-based", 0);
}

// ── Trip earnings: same defensive pattern ─────

async function sendTripConfirmPrompt(
  driver: Driver,
  organizationId: string,
  pending: PendingTrip,
  lang: SaathiLang,
): Promise<string | null> {
  const peers: Record<number, number> = {
    85: 75, 75: 85,
    65: 75, 95: 85,
    55: 65,
    50: 5, 5: 50,
    30: 3, 3: 30,
    40: 4, 4: 40,
    180: 1800, 1800: 180,
    250: 2500, 2500: 250,
  };
  const peer = peers[pending.fareInr];
  const ask =
    lang === "kn"
      ? `Trip ₹${pending.fareInr} ಸರಿಯಾ ಭಾಯಿ?\n\n` +
        (peer ? `(${peer} ಆಗಿದ್ರೆ — "${peer}" ಕಳಿಸು)\n` : "") +
        `haan ಅಂದ್ರೆ confirm, illa ಅಂದ್ರೆ correct number ಕಳಿಸು (ಉದಾ: 1800).`
      : lang === "hi"
      ? `Trip ₹${pending.fareInr} sahi hai bhai?\n\n` +
        (peer ? `(agar ${peer} tha — "${peer}" bhej de)\n` : "") +
        `haan likh confirm karne ke liye, ya sahi number bhej (jaise: 1800).`
      : `Trip ₹${pending.fareInr} — is that right?\n\n` +
        (peer ? `(if it was ${peer}, just send "${peer}")\n` : "") +
        `Reply yes to confirm, or send the correct number (e.g. 1800).`;

  const sendResult = await sendWhatsappMessage(organizationId, {
    to: driver.phoneNumber,
    type: "text",
    body: ask,
  });
  await db.insert(coachMessages).values({
    driverId: driver.id,
    role: "coach",
    type: "text",
    content: ask,
    source: "whatsapp",
    whatsappMessageId: sendResult?.messageId || null,
    model: "rule-based",
    tokensCost: "0",
    metadata: {
      tripConfirm: { pending },
    } as any,
  });
  return sendResult?.messageId || null;
}

async function tryResolvePendingTripConfirm(
  driver: Driver,
  text: string,
  organizationId: string,
  lang: SaathiLang,
): Promise<string | null> {
  if (!text) return null;
  const trimmed = text.trim();

  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const [last] = await db
    .select()
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driver.id),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, cutoff),
        sql`${coachMessages.metadata}->'tripConfirm'->'pending' IS NOT NULL`,
      ),
    )
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!last) return null;

  const pending = ((last.metadata as any)?.tripConfirm?.pending || null) as
    | PendingTrip
    | null;
  if (!pending) return null;

  const bareNumber = trimmed.match(/^[₹रु.\s]*([0-9]{1,7})\s*(rupees?|rupaye|rupaayi|ರೂ|रु)?\s*$/i);
  let resolvedFare: number | null = null;
  let isCancel = false;
  if (bareNumber) {
    const n = Number(bareNumber[1]);
    if (Number.isFinite(n) && n > 0) resolvedFare = n;
  } else if (isAffirmation(trimmed)) {
    resolvedFare = pending.fareInr;
  } else if (isDenial(trimmed)) {
    isCancel = true;
  } else {
    return null;
  }

  const resolvedMeta = {
    ...((last.metadata as any) || {}),
    tripConfirm: {
      ...((last.metadata as any)?.tripConfirm || {}),
      pending: null,
      resolved: true,
      resolvedFare,
      cancelled: isCancel,
    },
  };
  await db.update(coachMessages).set({ metadata: resolvedMeta as any }).where(eq(coachMessages.id, last.id));

  if (isCancel) {
    const reply =
      lang === "kn"
        ? `ಸರಿ ಭಾಯಿ, log ಮಾಡ್ಲಿಲ್ಲ. ಸರಿ amount ಬಂದಾಗ ಪುನಃ ಕಳಿಸು.`
        : lang === "hi"
        ? `Theek hai bhai, log nahi kiya. Sahi amount aaye to dobara bhej.`
        : `Ok bhai, didn't log. Send again with the right amount.`;
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  if (resolvedFare == null) return null;

  try {
    await persistExtractedTrip(
      driver,
      {
        fareInr: resolvedFare,
        distanceKm: pending.distanceKm ?? undefined,
        durationMin: pending.durationMin ?? undefined,
        notes: pending.notes ?? undefined,
      } as ExtractedTrip,
      pending.sourceMessageId,
    );
  } catch (e: any) {
    console.error("[Saathi-TripConfirm] persist failed:", e?.message || e);
  }

  const reply =
    lang === "kn"
      ? `Sari, ₹${resolvedFare} trip log ಮಾಡಿದ್ದೇನೆ. 🙏`
      : lang === "hi"
      ? `Theek hai bhai — ₹${resolvedFare} trip log kar diya. 🙏`
      : `Got it — logged trip ₹${resolvedFare}. 🙏`;
  return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
}

async function tryResolvePendingDocConfirm(
  driver: Driver,
  text: string,
  organizationId: string,
  lang: SaathiLang,
): Promise<string | null> {
  if (!text) return null;
  if (!isAffirmation(text) && !isDenial(text)) return null;

  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  const [last] = await db
    .select()
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driver.id),
        eq(coachMessages.role, "coach"),
        gte(coachMessages.createdAt, cutoff),
        sql`${coachMessages.metadata}->'docConfirm'->'pending' IS NOT NULL`,
      ),
    )
    .orderBy(sql`${coachMessages.createdAt} DESC`)
    .limit(1);
  if (!last) return null;

  const pending = ((last.metadata as any)?.docConfirm?.pending || null) as {
    documentId: string;
    type: SaathiImageType;
    confidence: number;
    fields: Record<string, any>;
    sourceMessageId: string;
  } | null;
  if (!pending) return null;

  // Mark resolved so the next yes/no doesn't double-trigger.
  const resolvedMeta = {
    ...((last.metadata as any) || {}),
    docConfirm: { ...((last.metadata as any)?.docConfirm || {}), pending: null, resolved: true },
  };
  await db.update(coachMessages).set({ metadata: resolvedMeta as any }).where(eq(coachMessages.id, last.id));

  if (isDenial(text)) {
    // Driver rejects our guess. Flag the doc and ask what it really is.
    try {
      await db.update(driverDocuments).set({
        aiExtractedData: { ...(pending.fields || {}), driverRejectedAt: new Date().toISOString(), claimedType: pending.type },
        documentType: "photo",
      }).where(eq(driverDocuments.id, pending.documentId));
    } catch (e: any) {
      console.error("[Saathi-DocConfirm] rejection update failed:", e?.message || e);
    }
    const reply =
      lang === "hi"
        ? `Achha, galat samjha bhai — to ye kya hai? RC, insurance, PUC, license, ya kuch aur?`
        : lang === "kn"
        ? `Sari anna, thappu artha aaytu — idhu enu? RC, insurance, PUC, license, athava bere?`
        : `Got it wrong bhai — what is this? RC, insurance, PUC, license, or something else?`;
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  // Affirmation — driver confirms our classification.
  const exp =
    pending.fields?.expiry ||
    pending.fields?.rcExpiry ||
    pending.fields?.insuranceExpiry ||
    pending.fields?.pucExpiry ||
    pending.fields?.licenseExpiry ||
    null;
  try {
    await db.update(driverDocuments).set({
      status: "approved",
      aiExtractedData: { ...(pending.fields || {}), driverConfirmedAt: new Date().toISOString() },
    }).where(eq(driverDocuments.id, pending.documentId));
  } catch (e: any) {
    console.error("[Saathi-DocConfirm] confirmation update failed:", e?.message || e);
  }

  // Honest reply: only promise reminders if we actually have an expiry to
  // remind on. Reminder cron is the next sprint — we keep it vague but
  // truthful here ("expire hone se pehle bata dunga") only when expiry
  // exists.
  const label = imageTypeLabel(pending.type);
  let reply: string;
  if (exp) {
    reply =
      lang === "hi"
        ? `Pakka kar diya bhai — ${label} safe hai. Expiry ${exp} se pehle bata dunga.`
        : lang === "kn"
        ? `Pakka anna — ${label} safe ide. Expiry ${exp} mundhe heltini.`
        : `Locked in — ${label} saved. I'll remind you before ${exp}.`;
  } else {
    reply =
      lang === "hi"
        ? `Pakka bhai — ${label} safe hai. Expiry date thodi dhundli thi photo mein, ek baar type karke bhej de to reminder set kar dunga.`
        : lang === "kn"
        ? `Pakka anna — ${label} safe ide. Expiry date photo nalli spasta illa, type maadi kalisi reminder set maadtini.`
        : `Saved bhai — ${label} stored. Expiry was unclear in the photo; type it and I'll set a reminder.`;
  }
  return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
}


async function transcribeIfAudio(
  msg: InboundMessage,
  organizationId: string,
  driver: Driver,
): Promise<string | null> {
  if (msg.type !== "audio" || !msg.mediaId) return null;
  try {
    const buf = await downloadMetaMediaBuffer(organizationId, msg.mediaId);
    if (!buf) return null;

    // Pass the driver's confirmed language as a hint to STT. If the driver
    // hasn't confirmed yet, omit the hint and let the model auto-detect —
    // forcing "en" (the old default) was mistranscribing Kannada/Hindi
    // speech into garbled English words.
    const pref = (driver.preferredLanguage as SaathiLang | undefined) || undefined;
    const langHint = isLanguageConfirmed(driver) && pref ? pref : undefined;

    const { text, language } = await transcribeAudio(
      buf,
      msg.mediaMimeType || "audio/ogg",
      { language: langHint },
    );
    console.log(
      `[Saathi] Transcribed audio mediaId=${msg.mediaId} lang=${language} hint=${langHint ?? "auto"} → "${text.substring(0, 80)}"`,
    );

    // Kannada slang/code-mix normalizer: drivers say things like
    //   "trip aaytu 1800", "petrol 500 kottu", "toll 80 kottu".
    // Run a small LLM pass that REWRITES the transcript to canonical Kannada
    // + keep numbers/keywords. We skip this for non-Kannada to save cost.
    const effective: SaathiLang = pref === "kn" || language === "kn"
      ? "kn"
      : pref === "hi" || language === "hi"
        ? "hi"
        : "en";
    if (effective === "kn") {
      const normalized = await normalizeKannadaTranscript(text);
      if (normalized && normalized !== text) {
        console.log(`[Saathi] Kannada normalized: "${text.substring(0, 60)}" → "${normalized.substring(0, 60)}"`);
        return normalized;
      }
    }
    return text;
  } catch (e: any) {
    console.error("[Saathi] Transcription failed:", e?.message || e);
    return null;
  }
}

// Cheap LLM pass that rewrites a Kannada/Roman-Kannada driver transcript into
// a clean canonical form so the downstream extractor sees consistent keywords
// (trip aaytu, petrol, toll, EMI, kharcha, etc.) regardless of dialect.
async function normalizeKannadaTranscript(raw: string): Promise<string | null> {
  const t = (raw || "").trim();
  if (!t || t.length < 3) return null;
  try {
    const sys = `You are a Kannada speech-to-text post-processor for a driver app.
Input: a noisy transcript from a cab/auto/truck driver. May be Kannada, Roman Kannada, or code-mixed with English/Hindi.
Output: a SHORT cleaned-up version of the same message, preserving meaning, numbers, and any rupee amounts.

CRITICAL — number handling:
- Convert ALL spoken Kannada/English number words to plain digits (0-9).
- Examples (Kannada → digits):
    ಎಂಬತ್ತೈದು / embattaidu / "eighty five" → 85
    ಐವತ್ತು / aivattu / "fifty" → 50
    ನೂರು / nooru / "hundred" → 100
    ನೂರ ಮೂವತ್ತು / nooru muvattu / "hundred thirty" / "100 30" → 130
    ನೂರ ಐವತ್ತು / nooru aivattu / "hundred fifty" / "100 50" → 150
    ಎರಡು ನೂರು / eradu nooru / "two hundred" / "200" → 200
    ಎರಡು ನೂರ ಐವತ್ತು / "two hundred fifty" / "200 50" → 250
    ಐನೂರು / ainooru / "five hundred" → 500
    ಸಾವಿರ / saavira / "thousand" → 1000
    ಎರಡು ಸಾವಿರ / eradu saavira → 2000
    ಸಾವಿರದ ಐನೂರು / saavirada ainooru → 1500
    "twenty rupees" → 20

IMPORTANT — compound number merging:
- If you see patterns like "100 30", "200 50", "1000 500" (hundred-unit + tens-unit separated), MERGE them:
    "100 30" → 130
    "100 50" → 150
    "200 30" → 230
    "500 50" → 550
    "1000 500" → 1500
    "2000 300" → 2300
- This happens when STT incorrectly splits compound Kannada numbers.
- Always merge when the second number is less than 100 after a hundred, or less than 1000 after a thousand.

- If you hear a small bare number (e.g. "five") in a context that clearly mentions a real-world expense (toll, fuel, EMI, rent), DO NOT shrink it — keep the listener honest:
    output the digit as-is and add a "?" right after it (e.g. "toll 5?") so the bot will ask for confirmation.
- NEVER drop the leading syllables of a compound number ("eighty-five" must not become "five").
- Currency words like "rupaayi", "rupee", "ರೂ", "₹" must be preserved (or normalized to "₹") next to the digit.

CONFUSABLE NUMBER PAIRS — these sound nearly identical over a phone mic and STT often picks the wrong one. ALWAYS append "?" after the digit when you transcribe any of these so the bot can ask the driver to confirm:
- ಎಪ್ಪತ್ತೈದು (75) ↔ ಎಂಬತ್ತೈದು (85)  /  "seventy five" ↔ "eighty five"  /  "satattar" ↔ "atthassi"
- ಅರವತ್ತೈದು (65) ↔ ಎಪ್ಪತ್ತೈದು (75)  /  "sixty five" ↔ "seventy five"
- ಐವತ್ತೈದು (55) ↔ ಅರವತ್ತೈದು (65)  /  "fifty five" ↔ "sixty five"
- ತೊಂಬತ್ತೈದು (95) ↔ ಎಂಬತ್ತೈದು (85)  /  "ninety five" ↔ "eighty five"
- ಮೂವತ್ತು (30) ↔ ಮೂರು (3)  /  "thirty" ↔ "three"
- ನಾಲ್ವತ್ತು (40) ↔ ನಾಲ್ಕು (4)  /  "forty" ↔ "four"
- ಐವತ್ತು (50) ↔ ಐದು (5)  /  "fifty" ↔ "five"
- ಆರೂನೂರು (600) ↔ ಆರು (6)  /  "six hundred" ↔ "six"
Rule: any time the digit you're emitting falls into one of these pairs, output it WITH a trailing "?" (e.g. "toll 75?", "petrol 500?"). The bot will then ask the driver to confirm. This is mandatory — better one extra confirm than a wrong amount.

Slang normalization:
  trip aaytu / trip mugiyitu / cover aaytu → "trip aaytu"
  petrol haakidini / petrol kottu / petrol haakide → "petrol kottu"
  diesel haakidini → "diesel kottu"
  toll kottu / toll kotte → "toll kottu"
  chai / tea kudidu → "chai"
  oota / food / ootha aagidu → "food"
  EMI katti / kist katti → "EMI katti"
  bhada / rent kotte → "rent kottu"
  challan / fine bittu → "challan"
  PUC madisi → "PUC"
  insurance / vime / beema → "insurance"
  RC / kaagada → "RC"
  service / repair / mechanic ge hodvu → "repair"
  puncture / tyre badalisidu → "tyre"

Final rules:
- Keep it Kannada-leaning. If the original is Roman Kannada, keep it Roman Kannada — do NOT translate to English.
- Drop filler words ("alla", "nan", "actually") only if they don't change meaning.
- Reply with ONLY the cleaned line, no quotes, no explanation.`;
    const resp = await getOpenAI().chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: sys },
        { role: "user", content: t },
      ],
      max_tokens: 120,
      temperature: 0,
    });
    const out = resp.choices[0]?.message?.content?.trim() || "";
    return out || null;
  } catch (e: any) {
    console.warn("[Saathi] normalizeKannadaTranscript skipped:", e?.message || e);
    return null;
  }
}

// ============================================
// Top-level handler
// ============================================
export async function handleSaathiInboundMessage(
  msgIn: InboundMessage,
  organizationId: string,
): Promise<string | null> {
  // 1. Resolve driver
  const driver = await resolveOrCreateSaathiDriver(msgIn.from);

  // 2. Voice → text  /  image|document → store as driver document
  const msg: InboundMessage = { ...msgIn };
  let transcribedFromMediaId: string | undefined;
  let mediaPersisted: Awaited<ReturnType<typeof persistInboundMedia>> = null;
  if (msg.type === "audio") {
    const transcript = await transcribeIfAudio(msg, organizationId, driver);
    if (transcript) {
      msg.body = transcript;
      transcribedFromMediaId = msg.mediaId;
    } else {
      msg.body = "[voice note]";
    }
  } else if (msg.type === "image" || msg.type === "document") {
    // Trip-screenshot fast-path: forwarded Ola/Uber/etc. summary images.
    // Only images go through OCR; docs (PDFs) keep going to driver_documents.
    if (msg.type === "image") {
      const tripHandled = await tryHandleTripScreenshot(driver, msg, organizationId);
      if (tripHandled) return tripHandled;
    }
    mediaPersisted = await persistInboundMedia(driver, msg, organizationId);
    if (mediaPersisted) {
      // Handwritten-diary fallback: drivers often forward a photo of their
      // hisaab register with no caption. The cheap classifier inside
      // persistInboundMedia identifies it as trip_screenshot; if so, run the
      // full trip OCR now (caption hint isn't required).
      const tCls = mediaPersisted.classification;
      if (
        msg.type === "image" &&
        tCls &&
        tCls.type === "trip_screenshot" &&
        tCls.confidence >= 0.55
      ) {
        const forced = await tryHandleTripScreenshot(
          driver,
          msg,
          organizationId,
          { force: true },
        );
        if (forced) return forced;
      }
      // Vehicle-doc short-circuit: if the classifier is confident this is
      // an RC / insurance / PUC / license, skip the LLM and ask the driver
      // to confirm with a deterministic prompt. This is the only place we
      // promise reminders — and only AFTER haan from the driver.
      const docCls = mediaPersisted.classification;
      if (
        docCls &&
        docCls.confidence >= 0.6 &&
        toDriverDocumentType(docCls.type) &&
        mediaPersisted.documentId
      ) {
        const docLang = detectLanguage(msg.body);
        if (driver.preferredLanguage !== docLang) {
          await db.update(drivers).set({ preferredLanguage: docLang }).where(eq(drivers.id, driver.id));
        }
        await persistInbound(driver, msg, transcribedFromMediaId);
        const wamid = await sendDocConfirmPrompt(
          driver,
          organizationId,
          docLang,
          mediaPersisted.documentId,
          docCls,
          msg.messageId,
        );
        if (wamid) return wamid;
      }
      // Build a synthetic note so the LLM knows EXACTLY what we saw and is
      // forced to respond against grounded data instead of hallucinating
      // "main RC reminder dunga" on every photo.
      const caption = (msg.body || "").trim();
      const c = mediaPersisted.classification;
      const parts: string[] = [];
      if (c && c.confidence > 0) {
        parts.push(
          `[image:${c.type} confidence=${c.confidence.toFixed(2)}]`,
        );
        if (c.summary) parts.push(`[summary: ${c.summary}]`);
        // Surface a few key fields verbatim so the bot can quote them back.
        const fkeys = Object.keys(c.fields || {}).filter(
          (k) => c.fields[k] !== null && c.fields[k] !== "" && c.fields[k] !== undefined,
        );
        if (fkeys.length) {
          const flat = fkeys
            .slice(0, 8)
            .map((k) => `${k}=${JSON.stringify(c.fields[k])}`)
            .join(", ");
          parts.push(`[fields: ${flat}]`);
        }
      } else {
        parts.push(
          `[image:unknown — classifier unavailable. Ask the driver what this photo is. Do NOT promise reminders.]`,
        );
      }
      if (mediaPersisted.expenseLogged) {
        const e = mediaPersisted.expenseLogged;
        parts.push(
          `[auto-logged expense: ₹${e.amount} bucket=${e.bucket}${e.subcategory ? " sub=" + e.subcategory : ""}]`,
        );
      } else if (
        c &&
        ["fuel_bill", "parts_bill", "food_bill", "toll_receipt"].includes(c.type)
      ) {
        // Receipt detected but total couldn't be parsed (handwritten bill,
        // faded ink, partial photo). Tell the persona to ASK the driver for
        // the amount in their language, do NOT pretend it was logged.
        parts.push(
          `[expense receipt detected (${c.type}) but amount unreadable — ask the driver: "Total kitna tha bill mein? / ಬಿಲ್ ಎಷ್ಟು ರೂಪಾಯಿ?" Do NOT confirm any expense yet.]`,
        );
      }
      const note = parts.join(" ");
      msg.body = caption ? `${caption}\n${note}` : note;
    } else {
      msg.body = msg.body || `[${msg.type}]`;
    }
  }

  // 3. Language — script wins, else driver's confirmed pref, else "en".
  //    A short Roman greeting like "Hi" must NOT silently lock the driver
  //    into English; that's handled by the picker in step 6.6.
  const scriptLang: SaathiLang | null = msg.body && KANNADA.test(msg.body)
    ? "kn"
    : msg.body && DEVANAGARI.test(msg.body)
      ? "hi"
      : null;
  const lang = effectiveLanguage(driver, msg.body);
  if (scriptLang) {
    // Driver actually wrote in Hindi/Kannada — lock it in.
    const prefs = { ...((driver.onboardingPreferences as any) || {}), languageConfirmed: true };
    if (driver.preferredLanguage !== scriptLang || !isLanguageConfirmed(driver)) {
      await db
        .update(drivers)
        .set({ preferredLanguage: scriptLang, onboardingPreferences: prefs as any })
        .where(eq(drivers.id, driver.id));
      driver.preferredLanguage = scriptLang;
      (driver as any).onboardingPreferences = prefs;
    }
  } else if (driver.preferredLanguage !== lang) {
    // Roman text path: only update preferredLanguage to track effective lang;
    // do NOT mark languageConfirmed. The picker (step 6.6) is the only thing
    // that flips that flag, so we keep the option open to ask once.
    await db.update(drivers).set({ preferredLanguage: lang }).where(eq(drivers.id, driver.id));
    driver.preferredLanguage = lang;
  }

  // 4. Persist inbound
  await persistInbound(driver, msg, transcribedFromMediaId);

  // 5. Cost cap (skip for commands)
  const cmdParsed = parseCommand(msg.body);
  if (!cmdParsed.cmd) {
    const spent = await getTodaySpendInr(driver.id);
    if (spent >= DAILY_COST_CAP_INR) {
      const wamid = await sendAndLog(driver, organizationId, RATE_LIMIT_MSG[lang], "rule-based", 0);
      return wamid;
    }
  }

  // 6. Command pre-filter
  if (cmdParsed.cmd) {
    console.log(`[Saathi] Processing command: ${cmdParsed.cmd} for driver ${driver.id}`);
    const reply = await handleCommand(driver, organizationId, cmdParsed, lang);
    console.log(`[Saathi] Command ${cmdParsed.cmd} returned reply: "${reply.substring(0, 100)}${reply.length > 100 ? '...' : ''}"`);
    return await sendAndLog(driver, organizationId, reply, "rule-based", 0);
  }

  // 6.5. Pending OCR confirmation: if the previous coach message was an
  // OCR-confirmation request and this inbound is a haan/nahi, resolve it
  // before any other AI work fires.
  if (msg.type !== "image" && msg.type !== "document") {
    const langResolved = await tryResolvePendingLangPicker(driver, msg.body || "", organizationId);
    if (langResolved) return langResolved;
    const expenseResolved = await tryResolvePendingExpenseConfirm(driver, msg.body || "", organizationId, lang);
    if (expenseResolved) return expenseResolved;
    const tripResolved = await tryResolvePendingTripConfirm(driver, msg.body || "", organizationId, lang);
    if (tripResolved) return tripResolved;
    const docResolved = await tryResolvePendingDocConfirm(driver, msg.body || "", organizationId, lang);
    if (docResolved) return docResolved;
    const ocrResolved = await tryResolvePendingOcr(driver, msg.body || "", organizationId, lang);
    if (ocrResolved) return ocrResolved;
  }

  // 6.6. Language picker — fire ONCE for active drivers who never confirmed
  // a language. Hindi/Kannada script writers are auto-confirmed in step 3
  // so they never see this prompt.
  if (msg.type === "text" && shouldOfferLangPicker(driver, msg)) {
    const wamid = await sendLanguagePicker(driver, organizationId);
    return wamid;
  }

  // 7. Onboarding flow: AI-driven 3-step conversation. Drivers in
  //    "onboarding" / "onboarding_name" / "onboarding_profile" status get a
  //    stage-aware AI reply (gpt-4o-mini). Full intent/reply pipeline only
  //    kicks in once status is "active".
  if (
    !driver.onboardingComplete &&
    (driver.status === "onboarding" ||
      driver.status === "onboarding_name" ||
      driver.status === "onboarding_profile")
  ) {
    const out = await runOnboardingTurn(driver, msg.body || "", lang);
    if (out && out.text) {
      return await sendAndLog(driver, organizationId, out.text, "gpt-4o-mini", out.tokens);
    }
  }

  // 8. AI extraction
  let extractTokens = 0;
  let intent: IntentResult = { intent: "unknown", confidence: 0 };
  try {
    const out = await classifyAndExtract(msg.body || "", driver);
    intent = out.result;
    extractTokens = out.tokens;
  } catch (e: any) {
    console.error("[Saathi] classifyAndExtract failed:", e?.message || e);
  }

  // 9. For VOICE messages → confirm before persisting (STT might misinterpret).
  // For TEXT messages → trust the typed input and persist directly.
  // We deliberately do NOT gate on intent.intent here. The extractor often
  // labels trip/expense-bearing messages as "smalltalk" or "unknown" while
  // still populating the structured `trip`/`expense` objects.
  const isVoiceMessage = !!transcribedFromMediaId;
  console.log(
    `[Saathi-Confirm] intent=${intent.intent} hasTrip=${!!intent.trip} hasExpense=${!!intent.expense} ` +
    `tripFare=${intent.trip?.fareInr ?? "-"} expenseAmt=${intent.expense?.amountInr ?? "-"} ` +
    `isVoice=${isVoiceMessage}`,
  );

  // 9a. Trip earnings → confirm if voice, persist if text.
  if (intent.trip) {
    const fare = intent.trip.fareInr;
    if (fare == null || !Number.isFinite(Number(fare)) || Number(fare) <= 0) {
      // Trip mentioned but no amount — ask plainly.
      const ask =
        lang === "kn"
          ? `Trip ಎಷ್ಟು ರೂಪಾಯಿ ಬಂತು ಭಾಯಿ? ಬರೀ number ಕಳಿಸು (ಉದಾ: 1800).`
          : lang === "hi"
          ? `Trip mein kitne paise mile bhai? Sirf number bhej (jaise: 1800).`
          : `How much did the trip earn? Just send the number (e.g. 1800).`;
      return await sendAndLog(driver, organizationId, ask, "rule-based", 0);
    }
    
    // Voice message → confirm first
    if (isVoiceMessage) {
      const wamid = await sendTripConfirmPrompt(
        driver,
        organizationId,
        {
          fareInr: Number(fare),
          distanceKm: intent.trip.distanceKm != null ? Number(intent.trip.distanceKm) : null,
          durationMin: intent.trip.durationMin != null ? Number(intent.trip.durationMin) : null,
          notes: intent.trip.notes || null,
          rawTranscript: msg.body || "",
          sourceMessageId: msg.messageId,
        },
        lang,
      );
      return wamid;
    }
    
    // Text message → persist directly
    await persistExtractedTrip(driver, intent.trip, msg.messageId);
    const ack =
      lang === "kn"
        ? `✅ ₹${fare} ದಾಖಲಾಗಿದೆ ಭಾಯಿ`
        : lang === "hi"
        ? `✅ ₹${fare} note kar liya bhai`
        : `✅ Noted ₹${fare}`;
    return await sendAndLog(driver, organizationId, ack, "rule-based", 0);
  }

  let kharchaInsight: KharchaInsight | null = null;
  let expenseAck: { text: string; shouldSkipAiReply: boolean } | null = null;

  // 9b. Expense → confirm if voice, persist if text.
  if (intent.expense) {
    const bucket: ExpenseBucket = (
      ["fuel", "vehicle", "compliance", "daily", "finance", "other"].includes(intent.expense.bucket)
        ? intent.expense.bucket
        : categoryToBucket(intent.expense.bucket as any)
    ) as ExpenseBucket;
    const amt = intent.expense.amountInr;
    if (amt == null || !Number.isFinite(Number(amt)) || Number(amt) <= 0) {
      // Expense mentioned but no usable amount — ask plainly.
      const label = expenseBucketLabel(bucket, lang);
      const ask =
        lang === "kn"
          ? `${label} ಎಷ್ಟು ರೂಪಾಯಿ ಆಯ್ತು ಭಾಯಿ? ಬರೀ number ಕಳಿಸು (ಉದಾ: 85).`
          : lang === "hi"
          ? `${label} kitne rupaye ka tha bhai? Sirf number bhej (jaise: 85).`
          : `How many rupees was the ${label}? Just send the number (e.g. 85).`;
      return await sendAndLog(driver, organizationId, ask, "rule-based", 0);
    }
    
    // Voice message → confirm first
    if (isVoiceMessage) {
      const wamid = await sendExpenseConfirmPrompt(
        driver,
        organizationId,
        {
          bucket,
          subcategory: intent.expense.subcategory || null,
          amountInr: Number(amt),
          notes: intent.expense.notes || null,
          rawTranscript: msg.body || "",
          sourceMessageId: msg.messageId,
        },
        lang,
      );
      return wamid;
    }
    
    // Text message → persist directly
    const insight = await persistExtractedExpense(driver, bucket, intent.expense, msg.messageId);
    const label = expenseBucketLabel(bucket, lang);
    const todayTotal = await loadTodayBucketTotal(driver.id, bucket);
    const ack =
      lang === "kn"
        ? `✅ ${label} ₹${amt} ದಾಖಲಾಗಿದೆ\nಇವತ್ತಿನ ${label}: ₹${todayTotal}`
        : lang === "hi"
        ? `✅ ${label} ₹${amt} note kar liya\nAaj ka ${label}: ₹${todayTotal}`
        : `✅ Noted ${label} ₹${amt}\nToday's ${label}: ₹${todayTotal}`;
    return await sendAndLog(driver, organizationId, ack + (insight ? `\n\n${insight}` : ""), "rule-based", 0);
  }

  // 9c. Last-resort regex catch FOR VOICE ONLY: extractor returned NO trip/expense object,
  // but the driver clearly spoke a rupee amount. We can't be sure of the
  // bucket here, but we should still ask before silently dropping it.
  // Pattern matches "₹1800", "1800 rs", "1800 rupaayi", "1800 rupye", or
  // a bare 2–6 digit number when the message also contains an
  // expense-ish keyword (petrol, diesel, toll, EMI, fuel, parking, food,
  // chai, repair, rent, kist).
  // Skip this for text messages - if user typed it and AI didn't extract it, trust the AI.
  if (isVoiceMessage && msg.body) {
    const moneyMatch = msg.body.match(
      /(?:₹|रु\.?|ರೂ\.?|rs\.?\s*)\s*([0-9]{1,7})|([0-9]{2,6})\s*(?:rupees?|rupaye|rupaayi|ರೂಪಾಯಿ|रुपए|रुपये|₹)/i,
    );
    const expenseKeyword = /(petrol|diesel|cng|fuel|toll|parking|food|chai|tea|repair|service|tyre|puncture|EMI|kist|rent|kiraya|bhada|RC|insurance|beema|PUC|permit|challan|fine)/i;
    const amountFromText = moneyMatch ? Number(moneyMatch[1] || moneyMatch[2]) : null;
    if (
      amountFromText != null &&
      Number.isFinite(amountFromText) &&
      amountFromText > 0 &&
      expenseKeyword.test(msg.body)
    ) {
      console.log(`[Saathi-Confirm] regex fallback caught amount=${amountFromText} from voice`);
      const wamid = await sendExpenseConfirmPrompt(
        driver,
        organizationId,
        {
          bucket: "other" as ExpenseBucket,
          subcategory: null,
          amountInr: amountFromText,
          notes: msg.body,
          rawTranscript: msg.body,
          sourceMessageId: msg.messageId,
        },
        lang,
      );
      return wamid;
    }
  }

  // 9d. Note: the old "short-circuit ack" branch was removed — every
  // amount-bearing turn now returns above via the confirm prompt, so we
  // only get here for greetings/queries/smalltalk that have no amount.
  void expenseAck;
  void kharchaInsight;

  // 10. AI reply
  const recent = await loadRecentTurns(driver.id, 6);
  // Load AFTER persisting so the just-logged trip/expense is in the totals.
  const ledger = await loadLedgerSummary(driver.id);
  // Profile gaps drive the soft, voluntary nudges (RC, family, goals, ...).
  const turns = await countDriverTurns(driver.id);
  const gaps = await loadProfileGaps(driver.id, turns);
  let replyText = "";
  let replyTokens = 0;
  try {
    const out = await generateReply(driver, msg.body || "", lang, intent, recent, ledger, gaps);
    replyText = out.text;
    replyTokens = out.tokens;
  } catch (e: any) {
    console.error("[Saathi] generateReply failed:", e?.message || e);
    replyText =
      lang === "hi"
        ? "भाई, अभी थोड़ी दिक्कत है — 2 मिनट में दोबारा try कर।"
        : lang === "kn"
        ? "ಅಣ್ಣ, ಸ್ವಲ್ಪ ಸಮಸ್ಯೆ ಆಯ್ತು — 2 ನಿಮಿಷದಲ್ಲಿ ಮತ್ತೆ try ಮಾಡು."
        : "Bhai, small glitch — try again in 2 mins.";
  }

  // 11. Send + log (combined token cost from both passes)
  // Order: ack (data confirmation) → empathic AI reply → kharcha insight.
  // Ack first so any miscategorisation surfaces immediately and the driver
  // can correct before reading the empathic line.
  const parts: string[] = [];
  if (expenseAck) parts.push(expenseAck.text);
  if (replyText) parts.push(replyText);
  if (kharchaInsight) parts.push(kharchaInsight.text);
  const finalReply = parts.join("\n\n");
  return await sendAndLog(
    driver,
    organizationId,
    finalReply,
    "gpt-4o-mini",
    extractTokens + replyTokens,
  );
}

async function sendAndLog(
  driver: Driver,
  organizationId: string,
  text: string,
  model: string,
  tokens: number,
): Promise<string | null> {
  let wamid: string | null = null;
  try {
    console.log(`[Saathi] Sending message to ${driver.phoneNumber}: "${text.substring(0, 100)}${text.length > 100 ? '...' : ''}"`);
    const r = await sendWhatsappMessage(organizationId, {
      to: driver.phoneNumber,
      type: "text",
      body: text,
    });
    wamid = r.messageId || null;
    console.log(`[Saathi] Message sent successfully, wamid=${wamid}`);
  } catch (e) {
    console.error("[Saathi] sendWhatsappMessage failed:", e);
  }
  await persistOutbound(driver, text, model, tokens, wamid || undefined);
  return wamid;
}
