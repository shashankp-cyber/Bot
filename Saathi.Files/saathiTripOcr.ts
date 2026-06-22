/**
 * Saathi Trip-Screenshot OCR — gpt-4o vision pipeline.
 *
 * Indian drivers work multiple platforms (Ola, Uber, Rapido, InDrive, Porter,
 * Namma Yatri, Yatri Sathi, Blu Smart). Manual log entry = friction = drop-off.
 * If they just forward us the platform's daily-summary screenshot, we read it
 * and propose a structured log; one-tap "haan" confirms, we insert the trip.
 *
 * Cost discipline:
 *   - gpt-4o vision call ≈ ₹0.8–1.5 per image (varies with size).
 *   - Hard cap: 3 OCR calls / driver / day. Counted from coach_messages where
 *     metadata->>'ocr' IS NOT NULL and createdAt >= startOfDayIST.
 *   - Caller MUST also respect DAILY_COST_CAP_INR before calling.
 *
 * Privacy: we keep the image bytes only long enough to call OpenAI; the image
 * URL stored on coach_messages already lives in R2 and falls under the same
 * driver-data deletion path as everything else.
 */
import OpenAI from "openai";
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../db";
import { coachMessages } from "@shared/schema";

let _openai: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!_openai) {
    if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY not set");
    _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return _openai;
}

// ============================================
// Types
// ============================================
export type RidePlatform =
  | "ola"
  | "uber"
  | "rapido"
  | "indrive"
  | "porter"
  | "namma_yatri"
  | "yatri_sahi"
  | "blu_smart"
  | "diary"
  | "unknown";

export interface TripOcrResult {
  platform: RidePlatform;
  platformLabel: string;          // human label, e.g. "Ola", "Uber Auto"
  // Numbers — null if not visible
  tripCount: number | null;
  grossEarnings: number | null;   // before commission
  commission: number | null;      // platform cut (positive number)
  netEarnings: number | null;     // what driver actually gets
  incentives: number | null;      // bonus / surge / target
  onlineHours: number | null;
  distanceKm: number | null;
  // Date the screenshot is reporting on (driver might forward yesterday's)
  reportDate: string | null;      // YYYY-MM-DD or null
  // Expenses present on the SAME image (common on handwritten diary pages
  // that mix trip rows + kharcha rows). Empty array when none.
  expenses: Array<{
    category: string;             // 'petrol' | 'diesel' | 'cng' | 'fuel' |
                                  // 'maintenance' | 'tyre' | 'service' |
                                  // 'toll' | 'parking' | 'food' | 'tea' |
                                  // 'emi' | 'rent' | 'fine' | 'other'
    amount: number;
    note: string | null;          // free-text label as written on diary
  }>;
  // Confidence 0–1
  confidence: number;
  // Free-text reason if low-confidence (so we can ask driver instead of guess)
  notes: string | null;
}

export interface OcrCallResult {
  result: TripOcrResult | null;
  tokens: number;
  costInr: number;
  rawJson: string | null;
}

// ============================================
// Caption hints — cheap pre-filter before paying for vision
// ============================================
const PLATFORM_HINTS = [
  "ola", "uber", "rapido", "indrive", "in drive", "porter",
  "namma yatri", "namma", "yatri sahi", "yatri", "blu smart", "blusmart",
  // Handwritten diary / logbook hints
  "diary", "logbook", "log book", "register", "copy",
  "डायरी", "कॉपी", "रजिस्टर",
  "ಡೈರಿ", "ಕಾಪಿ", "ರಿಜಿಸ್ಟರ್",
];
const TRIP_HINTS = [
  "trip", "trips", "earning", "earnings", "kamai", "कमाई", "ಕಮಾಯಿ",
  "booking", "bookings", "fare", "fares", "summary", "report",
  "today", "yesterday", "हिसाब", "లೆಕ್ಕ", "ride", "rides",
  // Handwritten diary entries (kacha hisaab)
  "किराया", "खर्चा", "खर्च", "गाड़ी", "अाज", "कल",
  "ಬಾಡಿಗೆ", "ಖರ್ಚು", "ಗಾಡಿ", "ಇಂದು", "ನಿನ್ನೆ",
  "hisaab", "hisab", "kiraya", "kharcha", "kharch", "gaadi",
];

export function isLikelyTripScreenshot(caption?: string | null): boolean {
  if (!caption) return false;
  const c = caption.toLowerCase();
  const platform = PLATFORM_HINTS.some((h) => c.includes(h));
  const trip = TRIP_HINTS.some((h) => c.includes(h));
  return platform || trip;
}

// ============================================
// Daily call cap
// ============================================
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MAX_OCR_PER_DAY = 3;

export async function ocrCallsToday(driverId: string): Promise<number> {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  const istMidnight = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  const startUtc = new Date(istMidnight.getTime() - IST_OFFSET_MS);
  const [row] = await db
    .select({ c: sql<string>`COUNT(*)::text` })
    .from(coachMessages)
    .where(
      and(
        eq(coachMessages.driverId, driverId),
        gte(coachMessages.createdAt, startUtc),
        sql`${coachMessages.metadata}->>'ocr' IS NOT NULL`,
      ),
    );
  return Number(row?.c || 0);
}

// ============================================
// Vision prompt
// ============================================
const VISION_SYSTEM = `You are an OCR + parser for Indian rideshare driver-app screenshots
AND for handwritten driver diaries / hisaab books / cash-memo registers.
Identify the platform (Ola, Uber, Rapido, InDrive, Porter, Namma Yatri,
Yatri Sahi, Blu Smart) OR set platform="diary" if it's a handwritten driver
logbook page (single-day or multi-day rows of trips/earnings/expenses).
Extract today's earnings summary (or the specified day's row) in JSON only.
NO prose.

Rules:
- All money in Indian Rupees (₹), as numbers without commas (e.g. 1847 not "₹1,847").
- "trips" / "rides" / "bookings" / "ट्रिप" / "सवारी" / "ಸವಾರಿ" → tripCount.
- "earnings" / "fares" / "किराया" / "कमाई" / "ಕಮಾಯಿ" before commission → grossEarnings.
- "your earnings" / "net" / "payout" / "in-hand" / "शुद्ध" → netEarnings.
- "commission" / "service fee" / "platform fee" / "कटौती" → commission (positive number).
- "incentive" / "bonus" / "surge" / "target achieved" → incentives.
- "online hours" / "logged in" / "duty time" / "घंटे" / "ಗಂಟೆ" → onlineHours (decimal hours).
- For handwritten diaries: a single-day row often has columns like
  Date | Trips | KM | Kiraya/Earnings | Kharcha (fuel) | Net.
  Use the LAST row (today's) unless caption says otherwise.
  Treat "किराया" / "kiraya" / "कमाई" as grossEarnings.
  If only one money column exists, treat it as grossEarnings AND netEarnings.
- Expenses on the SAME page: handwritten diaries OFTEN list kharcha entries
  alongside trip earnings ("गैस 200", "diesel 500", "chai 30", "toll 80",
  "puncture 150", "EMI 800"). Extract EVERY individual expense line you can
  read into the expenses array. Each entry needs: category (one of
  'petrol' | 'diesel' | 'cng' | 'fuel' | 'maintenance' | 'tyre' | 'service'
  | 'toll' | 'parking' | 'food' | 'tea' | 'water' | 'emi' | 'rent' | 'fine'
  | 'challan' | 'other'), amount (INR number), note (free text as written,
  e.g. "puncture", "chai", "sunday EMI").
  Map words: डीजल/diesel→diesel, पेट्रोल/petrol→petrol, सीएनजी/cng→cng,
  tel/तेल/इंधन→fuel (when fuel type unclear),
  चाय/tea→tea, खाना/khana/food/नाश्ता→food, पानी/water→water,
  toll/टोल/टाका→toll, parking/पार्किंग→parking,
  service/सर्विस/गैसट/repair→maintenance, tyre/टायर/puncture→tyre,
  EMI/किस्त/loan→emi, rent/भाड़ा/मालिक→rent,
  challan/fine/चालान/जुर्माना→fine, else→other.
  If NO expense entries exist on the page, set expenses=[].
- Hindi/Kannada digits: read them as Latin numerals.
- If a field is not visible, set it to null. Do NOT invent.
- confidence: 0.9+ if all key fields are clearly readable, 0.6–0.8 if partial,
  <0.5 if image is unclear / not a rideshare or diary. Even handwritten
  diaries can be 0.7+ if the day's row is legible — don't penalise just
  because handwriting is messy.
- If the screenshot is NOT a rideshare summary AND NOT a driver diary,
  set platform="unknown" and confidence=0.

Return JSON exactly matching this shape:
{
  "platform": "ola|uber|rapido|indrive|porter|namma_yatri|yatri_sahi|blu_smart|diary|unknown",
  "platformLabel": "Ola | Uber | Rapido | Diary | ...",
  "tripCount": number|null,
  "grossEarnings": number|null,
  "commission": number|null,
  "netEarnings": number|null,
  "incentives": number|null,
  "onlineHours": number|null,
  "distanceKm": number|null,
  "reportDate": "YYYY-MM-DD"|null,
  "expenses": [{"category": string, "amount": number, "note": string|null}],
  "confidence": number,
  "notes": "short reason if confidence < 0.7, else null"
}`;

// gpt-4o pricing (Apr 2026): $2.50/M input, $10/M output. ~₹84/USD.
const COST_PER_1K_INPUT_INR = 0.21;
const COST_PER_1K_OUTPUT_INR = 0.84;

// ============================================
// Main entry — OCR an image buffer
// ============================================
export async function extractTripFromImage(
  imgBuf: Buffer,
  mimeType: string,
  caption?: string | null,
): Promise<OcrCallResult> {
  const dataUrl = `data:${mimeType || "image/jpeg"};base64,${imgBuf.toString("base64")}`;
  const userText = caption?.trim()
    ? `Driver caption: "${caption.trim()}"\nExtract today's summary as JSON.`
    : "Extract today's summary as JSON.";

  let raw = "";
  let inTokens = 0;
  let outTokens = 0;
  try {
    const resp = await getOpenAI().chat.completions.create({
      model: "gpt-4o",
      response_format: { type: "json_object" },
      max_tokens: 800,
      temperature: 0,
      messages: [
        { role: "system", content: VISION_SYSTEM },
        {
          role: "user",
          content: [
            { type: "text", text: userText },
            // detail="high" required for handwritten driver diaries; low
            // downsamples to ~512px and destroys ink legibility.
            { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
          ],
        },
      ],
    });
    raw = resp.choices[0]?.message?.content || "";
    inTokens = resp.usage?.prompt_tokens || 0;
    outTokens = resp.usage?.completion_tokens || 0;
  } catch (e: any) {
    console.error("[Saathi-OCR] vision call failed:", e?.message || e);
    return { result: null, tokens: 0, costInr: 0, rawJson: null };
  }

  const totalTokens = inTokens + outTokens;
  const costInr =
    (inTokens / 1000) * COST_PER_1K_INPUT_INR +
    (outTokens / 1000) * COST_PER_1K_OUTPUT_INR;

  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { result: null, tokens: totalTokens, costInr, rawJson: raw };
  }

  const result: TripOcrResult = {
    platform: normalizePlatform(parsed.platform),
    platformLabel: String(parsed.platformLabel || "").slice(0, 40) || "Unknown",
    tripCount: nullableInt(parsed.tripCount),
    grossEarnings: nullableNum(parsed.grossEarnings),
    commission: nullableNum(parsed.commission),
    netEarnings: nullableNum(parsed.netEarnings),
    incentives: nullableNum(parsed.incentives),
    onlineHours: nullableNum(parsed.onlineHours),
    distanceKm: nullableNum(parsed.distanceKm),
    reportDate: typeof parsed.reportDate === "string" ? parsed.reportDate : null,
    expenses: normalizeExpenses(parsed.expenses),
    confidence: typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0,
    notes: typeof parsed.notes === "string" ? parsed.notes.slice(0, 200) : null,
  };

  return { result, tokens: totalTokens, costInr, rawJson: raw };
}

function normalizePlatform(p: any): RidePlatform {
  const s = String(p || "").toLowerCase().replace(/[\s-]/g, "_");
  const known: RidePlatform[] = [
    "ola", "uber", "rapido", "indrive", "porter",
    "namma_yatri", "yatri_sahi", "blu_smart", "diary",
  ];
  return (known as string[]).includes(s) ? (s as RidePlatform) : "unknown";
}
function nullableNum(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function nullableInt(v: any): number | null {
  const n = nullableNum(v);
  return n === null ? null : Math.round(n);
}

const KNOWN_EXPENSE_CATEGORIES = new Set([
  "petrol", "diesel", "cng", "fuel", "charging",
  "maintenance", "tyre", "service", "repair", "carwash",
  "toll", "parking", "food", "tea", "water",
  "emi", "rent", "fine", "challan", "other",
]);

function normalizeExpenses(arr: any): TripOcrResult["expenses"] {
  if (!Array.isArray(arr)) return [];
  const out: TripOcrResult["expenses"] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const amount = nullableNum((raw as any).amount);
    if (amount === null || amount <= 0) continue;
    const cat = String((raw as any).category || "").toLowerCase().trim();
    const category = KNOWN_EXPENSE_CATEGORIES.has(cat) ? cat : "other";
    const note =
      typeof (raw as any).note === "string" && (raw as any).note.trim()
        ? (raw as any).note.trim().slice(0, 80)
        : null;
    out.push({ category, amount, note });
    if (out.length >= 20) break; // hard cap so a noisy page doesn't spam
  }
  return out;
}

// ============================================
// Confirmation message rendering (per language)
// ============================================
export function renderConfirmation(lang: "hi" | "kn" | "en", r: TripOcrResult): string {
  const platform = r.platformLabel || "platform";
  const trips = r.tripCount != null ? `${r.tripCount} trips` : null;
  const earn = r.netEarnings ?? r.grossEarnings;
  const earnStr = earn != null ? `₹${earn.toLocaleString("en-IN")}` : null;
  const hrs = r.onlineHours != null ? `${r.onlineHours}h` : null;

  const bits: string[] = [platform];
  if (trips) bits.push(trips);
  if (earnStr) bits.push(earnStr);
  if (hrs) bits.push(hrs);
  const summary = bits.join(" • ");

  // Expense lines (handwritten diary often mixes both)
  const expLines: string[] = [];
  if (r.expenses && r.expenses.length > 0) {
    const total = r.expenses.reduce((s, e) => s + e.amount, 0);
    for (const e of r.expenses.slice(0, 6)) {
      const label = e.note || e.category;
      expLines.push(`  • ${label} ₹${e.amount.toLocaleString("en-IN")}`);
    }
    if (r.expenses.length > 6) {
      expLines.push(`  • +${r.expenses.length - 6} more`);
    }
    expLines.push(`  Σ ₹${total.toLocaleString("en-IN")}`);
  }
  const expBlock = expLines.length
    ? "\n" + (lang === "hi" ? "खर्चा:" : lang === "kn" ? "ಖರ್ಚು:" : "Expenses:") + "\n" + expLines.join("\n")
    : "";

  if (lang === "hi") {
    return `भाई, photo पढ़ा — ${summary}.${expBlock}\nसही है? "हाँ" बोल तो हिसाब में डाल दूँ।`;
  }
  if (lang === "kn") {
    return `ಅಣ್ಣ, photo ಓದಿದೆ — ${summary}.${expBlock}\nಸರಿಯಾ? "ಹೌದು" ಅಂದ್ರೆ ಲೆಕ್ಕದಲ್ಲಿ ಸೇರಿಸ್ತೀನಿ.`;
  }
  return `Bhai, read the photo — ${summary}.${expBlock}\nSahi hai? Reply "haan" and I'll log it all.`;
}

export function renderLowConfidence(lang: "hi" | "kn" | "en", r: TripOcrResult): string {
  if (lang === "hi") {
    return `भाई, screenshot साफ नहीं दिख रहा। तू ही बता दे — आज कितने trips, कितने पैसे?`;
  }
  if (lang === "kn") {
    return `ಅಣ್ಣ, screenshot ಸರಿಯಾಗಿ ಕಾಣ್ತಿಲ್ಲ. ನೀನೇ ಹೇಳು — ಇದು ಖರ್ಚಾ ಅಥವಾ ಸಂಪಾದನೆಯಾ?`;
  }
  return `Bhai, screenshot isn't clear. Tell me — how many trips, how much earned today?`;
}

export function renderCapHit(lang: "hi" | "kn" | "en"): string {
  if (lang === "hi") {
    return `भाई, आज के 3 screenshots पढ़ चुका। बाकी तू type करके बता — मैं डाल दूँगा।`;
  }
  if (lang === "kn") {
    return `ಅಣ್ಣ, ಇವತ್ತಿನ 3 screenshots ಓದಿ ಆಯ್ತು. ಉಳಿದದ್ದು type ಮಾಡಿ ಹೇಳು.`;
  }
  return `Bhai, I've read 3 screenshots today. Type the rest and I'll log it.`;
}

// ============================================
// Affirmation / denial detection (multi-lingual, lenient)
// ============================================
const AFFIRM = [
  "haan", "haa", "han", "yes", "y", "ya", "yeah", "yep", "ok", "okay", "sahi", "sahi hai",
  "ji", "ji haan", "theek", "thik", "right", "correct",
  "हाँ", "हां", "जी", "सही", "ठीक",
  "ಹೌದು", "ಸರಿ", "ಆಯ್ತು",
];
const DENY = [
  "nahi", "nai", "no", "n", "wrong", "galat", "ghalat", "nope",
  "नहीं", "नही", "गलत",
  "ಇಲ್ಲ", "ತಪ್ಪು",
];

export function isAffirmation(text?: string | null): boolean {
  if (!text) return false;
  const t = text.trim().toLowerCase().replace(/[!.?]+$/g, "");
  if (AFFIRM.includes(t)) return true;
  // First word match
  const first = t.split(/\s+/)[0];
  return AFFIRM.includes(first);
}
export function isDenial(text?: string | null): boolean {
  if (!text) return false;
  const t = text.trim().toLowerCase().replace(/[!.?]+$/g, "");
  if (DENY.includes(t)) return true;
  const first = t.split(/\s+/)[0];
  return DENY.includes(first);
}

export const OCR_DAILY_CAP = MAX_OCR_PER_DAY;
