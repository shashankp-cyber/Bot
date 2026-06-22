/**
 * Saathi Image Classifier — single cheap vision call that figures out what
 * the driver actually sent us, and pulls structured fields when relevant.
 *
 * Why this exists:
 *   Earlier, ANY photo arriving on WhatsApp made Saathi promise "main RC ka
 *   reminder dunga, challan se bach jayega" — even when the photo was a chai
 *   bill or a selfie. We were lying. This module replaces the guess with one
 *   gpt-4o-mini vision call (~₹0.10) that returns a typed verdict + the
 *   fields we'd want to keep.
 *
 * Cost: gpt-4o-mini at low-detail images ≈ ₹0.05–0.15 per call. The caller
 * MUST already have passed the per-driver DAILY_COST_CAP_INR check.
 *
 * The classifier NEVER auto-promises anything. Promising / committing to
 * action lives in the bot layer, which now requires explicit driver
 * confirmation before promising reminders.
 */
import OpenAI from "openai";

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
export type SaathiImageType =
  | "rc"                  // Vehicle Registration Certificate
  | "insurance"           // Motor insurance certificate / policy
  | "puc"                 // Pollution Under Control cert
  | "license"             // Driving license
  | "fuel_bill"           // Petrol / diesel / CNG receipt
  | "parts_bill"          // Mechanic / spares / service invoice
  | "food_bill"           // Dhaba / restaurant / chai bill
  | "toll_receipt"        // Toll plaza / FASTag receipt
  | "emi_receipt"         // Loan EMI receipt / bank SMS screenshot
  | "trip_screenshot"     // Ola/Uber/Rapido daily summary (handled elsewhere)
  | "odometer"            // Photo of dashboard / odo reading
  | "selfie"              // Person's face, no document
  | "unknown";            // Genuinely can't tell

export interface ImageClassification {
  type: SaathiImageType;
  confidence: number;            // 0–1
  // Free-form fields the model pulled out. Shape varies by type.
  // We persist these as-is in driver_documents.aiExtractedData /
  // driver_expenses.aiExtractedData and only consume them when confident.
  fields: Record<string, any>;
  // Short driver-facing hint the bot can incorporate (e.g. "looks like an
  // RC for KA01AB1234"). NEVER a promise — that's the bot's job after
  // confirming with the driver.
  summary: string;
  rawJson: string | null;
  tokens: number;
  costInr: number;
}

// gpt-4o pricing (Apr 2026): $2.50/M input, $10.00/M output. ~₹84/USD.
// We use gpt-4o (not -mini) because handwritten kachcha bills are the core
// driver-facing path; -mini misreads scribbled numbers and ink-on-cash-memo.
// At detail="high" a typical bill costs ~₹1.5-2.5/image; daily cap is ₹25.
const COST_PER_1K_INPUT_INR = 0.21;
const COST_PER_1K_OUTPUT_INR = 0.84;

const SYSTEM_PROMPT = `You are an image classifier for an Indian driver's WhatsApp helper.
Look at the image and return JSON ONLY (no prose) with this shape:

{
  "type": "rc" | "insurance" | "puc" | "license" | "fuel_bill" | "parts_bill" | "food_bill" | "toll_receipt" | "emi_receipt" | "trip_screenshot" | "odometer" | "selfie" | "unknown",
  "confidence": 0.0–1.0,
  "summary": "one short English line a human can read, e.g. 'RC for KA01AB1234, expiry 2034-08-12'",
  "fields": { ...type-specific... }
}

Rules:
- If you can't tell, type="unknown", confidence < 0.4. Do not guess.
- All money in INR as a plain number (1234, not "₹1,234").
- Dates in YYYY-MM-DD where possible.
- Vehicle registration numbers normalised to UPPERCASE without spaces (e.g. KA01AB1234).
- Never invent data not visible in the image. Use null when missing.
- UPI payment screenshots (Google Pay, PhonePe, Paytm, BHIM, WhatsApp Pay) showing
  successful transactions → use type="emi_receipt" with lender=app name, emiAmount=amount paid

Many Indian driver bills are HANDWRITTEN on kachcha paper or cash-memo books
(small-town petrol pumps, dhabas, mechanic shops, tyre shops, toll-jam slips).
Read them carefully:
- The TOTAL is usually the largest number, often circled, double-underlined,
  or at bottom-right after "Total / Net / Grand Total / Rs. / ₹".
- Hindi/Kannada words for total: "कुल", "जोड़", "ಒಟ್ಟು", "मोट".
- Litres on a fuel bill: "3.5 L", "3.50 ltr", "3l 500ml". Fuel rate in 2026
  is roughly ₹90-110/L for petrol, ₹85-100/L for diesel — use that to
  disambiguate ₹ vs litres when only one number is clear.
- Even if line items are unreadable, set type=fuel_bill/parts_bill/food_bill
  with confidence 0.6+ as long as you can read the TOTAL clearly. The driver
  cares about the total being logged correctly more than the line items.
- If you can read the TOTAL but nothing else, fill total and leave the rest
  null. Do NOT lower confidence below 0.6 just because some fields are null.

Type-specific fields you MUST attempt:

rc → { regNo, vin, ownerName, vehicleClass, manufacturer, model, mfgYear, fuelType, rcExpiry, insuranceExpiry, pucExpiry }
insurance → { insurer, policyNo, regNo, expiry, premium, idv, ncbPercent, holderName }
puc → { regNo, expiry, station }
license → { dlNo, holderName, dob, validUpto, issueState, bloodGroup }
fuel_bill → { pumpBrand, pumpName, location, date, time, fuelType ('petrol'|'diesel'|'cng'|'unknown'), litres, ratePerLitre, total, regNo, odoKm, paymentMode }
parts_bill → { shopName, location, date, total, regNo, odoKm, lineItems: [{name, qty, amount}] }
food_bill → { vendor, location, date, time, total, items: [string] }
toll_receipt → { plaza, date, time, amount, regNo, vehicleClass }
emi_receipt → { lender, regNo, emiAmount, dueDate, principal, interest, tenureRemainingMonths, ratePercent }
  /* Also use emi_receipt for UPI payment screenshots (GPay, PhonePe, Paytm) 
     where driver is paying EMI/loan/rent. Set lender=app name, emiAmount=transaction amount */
trip_screenshot → { platform } /* deeper extraction handled elsewhere.
   Use type=trip_screenshot for BOTH (a) Ola/Uber/Rapido/InDrive/Porter/
   Namma Yatri/Yatri Sahi/Blu Smart app screenshots AND (b) handwritten
   driver diary / hisaab register / kaccha logbook pages with rows of
   trips & earnings — many Indian drivers maintain handwritten ledgers
   instead of (or in addition to) using ride-app screens. For diaries
   set platform="diary". */
odometer → { odoKm, fuelLevel }
selfie → {}
unknown → {}

If a field for the chosen type is not in the image, set it to null. Never set a field for a different type.`;

// ============================================
// Main entry
// ============================================
export async function classifyImage(
  imgBuf: Buffer,
  mimeType: string,
  caption?: string | null,
): Promise<ImageClassification> {
  const dataUrl = `data:${mimeType || "image/jpeg"};base64,${imgBuf.toString("base64")}`;
  const userText = caption?.trim()
    ? `Driver caption: "${caption.trim()}"\nClassify and extract.`
    : "Classify and extract.";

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
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: userText },
            // detail="high" is required to read handwritten kachcha bills.
            // detail="low" downsamples to ~512px which destroys ink legibility.
            { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
          ],
        },
      ],
    });
    raw = resp.choices[0]?.message?.content || "";
    inTokens = resp.usage?.prompt_tokens || 0;
    outTokens = resp.usage?.completion_tokens || 0;
  } catch (e: any) {
    console.error("[Saathi-Classify] vision call failed:", e?.message || e);
    return emptyResult(0, 0, null);
  }

  const totalTokens = inTokens + outTokens;
  const costInr =
    (inTokens / 1000) * COST_PER_1K_INPUT_INR +
    (outTokens / 1000) * COST_PER_1K_OUTPUT_INR;

  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyResult(totalTokens, costInr, raw);
  }

  const type = normalizeType(parsed?.type);
  const confidence =
    typeof parsed?.confidence === "number"
      ? Math.max(0, Math.min(1, parsed.confidence))
      : 0;
  const fields =
    parsed?.fields && typeof parsed.fields === "object" ? parsed.fields : {};
  const summary =
    typeof parsed?.summary === "string" ? parsed.summary.slice(0, 200) : "";

  return { type, confidence, fields, summary, rawJson: raw, tokens: totalTokens, costInr };
}

function normalizeType(t: any): SaathiImageType {
  const known: SaathiImageType[] = [
    "rc", "insurance", "puc", "license",
    "fuel_bill", "parts_bill", "food_bill", "toll_receipt", "emi_receipt",
    "trip_screenshot", "odometer", "selfie", "unknown",
  ];
  const s = String(t || "").toLowerCase();
  return (known as string[]).includes(s) ? (s as SaathiImageType) : "unknown";
}

function emptyResult(
  tokens: number,
  costInr: number,
  rawJson: string | null,
): ImageClassification {
  return {
    type: "unknown",
    confidence: 0,
    fields: {},
    summary: "",
    rawJson,
    tokens,
    costInr,
  };
}

// ============================================
// Helpers the bot layer uses to render honest acks
// ============================================
const DOC_TYPE_HUMAN: Record<SaathiImageType, string> = {
  rc: "RC",
  insurance: "insurance",
  puc: "PUC",
  license: "license",
  fuel_bill: "fuel bill",
  parts_bill: "mechanic bill",
  food_bill: "food bill",
  toll_receipt: "toll receipt",
  emi_receipt: "EMI receipt",
  trip_screenshot: "trip screenshot",
  odometer: "odometer photo",
  selfie: "photo",
  unknown: "photo",
};

export function imageTypeLabel(t: SaathiImageType): string {
  return DOC_TYPE_HUMAN[t] || "photo";
}

/**
 * Map our classification to the existing driverDocuments.documentType enum
 * the rest of the app uses. Returns null when the photo isn't a vehicle
 * document (e.g. fuel bill / food bill / selfie) — those don't belong in
 * driver_documents.
 */
export function toDriverDocumentType(t: SaathiImageType): string | null {
  switch (t) {
    case "rc":        return "vehicle_rc";
    case "insurance": return "insurance";
    case "puc":       return "puc";
    case "license":   return "driving_license";
    default:          return null;
  }
}

/**
 * Whether this image type is a money-spent receipt (fuel, parts, food, toll).
 * Used to decide if we should also create a driverExpenses row.
 */
export function isExpenseReceipt(t: SaathiImageType): boolean {
  return t === "fuel_bill" || t === "parts_bill" || t === "food_bill" || t === "toll_receipt" || t === "emi_receipt";
}
