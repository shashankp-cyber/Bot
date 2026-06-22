// ============================================================
// Saathi expense ack — confirm-by-mirroring
//
// Whenever the bot logs an expense, it speaks back the bucket name in
// the driver's vocabulary so any miscategorisation surfaces immediately
// ("नहीं भाई, वो tel नहीं था, gaadi-repair था" → driver self-corrects).
//
// 6 canonical buckets:
//   fuel       — petrol, diesel, CNG, EV charging
//   vehicle    — repair, service, tyre, carwash, spare parts
//   compliance — RC, insurance, PUC, permit, fitness, fine/challan
//   daily      — toll, parking, food, tea, water (on-route small spends)
//   finance    — EMI, rent, owner share, loan
//   other      — anything that doesn't fit
//
// Pattern A (high confidence ≥ 0.85): silent confirm + running total.
// Pattern B (low confidence < 0.85):  best guess + 1-line offer to switch.
// Pattern C: ambiguous (confidence < 0.5) — caller should fall through to
//             the regular AI reply so it can ask a clarifying question.
// ============================================================

export type ExpenseBucket =
  | "fuel"
  | "vehicle"
  | "compliance"
  | "daily"
  | "finance"
  | "other";

export const EXPENSE_BUCKETS: ExpenseBucket[] = [
  "fuel",
  "vehicle",
  "compliance",
  "daily",
  "finance",
  "other",
];

// Mirror of saathi_category_to_bucket() in scripts/add-expense-buckets.sql.
// Used so the bot can map a legacy category string (e.g. coming from the
// app dashboard) to a bucket on the fly.
const CATEGORY_TO_BUCKET: Record<string, ExpenseBucket> = {
  fuel: "fuel",
  petrol: "fuel",
  diesel: "fuel",
  cng: "fuel",
  charging: "fuel",
  repair: "vehicle",
  maintenance: "vehicle",
  carwash: "vehicle",
  tyre: "vehicle",
  service: "vehicle",
  rc: "compliance",
  insurance: "compliance",
  puc: "compliance",
  permit: "compliance",
  fine: "compliance",
  challan: "compliance",
  fitness: "compliance",
  toll: "daily",
  parking: "daily",
  food: "daily",
  tea: "daily",
  water: "daily",
  emi: "finance",
  rent: "finance",
  loan: "finance",
  owner_share: "finance",
  other: "other",
};

export function categoryToBucket(cat: string | null | undefined): ExpenseBucket {
  if (!cat) return "other";
  return CATEGORY_TO_BUCKET[cat.toLowerCase()] || "other";
}

// Per-language bucket vocabulary — short, what drivers actually say.
// `lang` is "hi" | "kn" | "en"; for kn we keep BOTH script & roman so
// drivers who type Kannada in roman ("kaagad", "gaadi") still see their
// word in our reply.
type Lang = "hi" | "kn" | "en";

const BUCKET_LABEL: Record<Lang, Record<ExpenseBucket, string>> = {
  hi: {
    fuel: "तेल",
    vehicle: "गाड़ी",
    compliance: "कागज़",
    daily: "रोज़",
    finance: "EMI",
    other: "बाक़ी",
  },
  kn: {
    fuel: "ತೈಲ",
    vehicle: "ಗಾಡಿ",
    compliance: "ಕಾಗದ",
    daily: "ಪ್ರತಿದಿನ",
    finance: "EMI",
    other: "ಬೇರೆ",
  },
  en: {
    fuel: "fuel",
    vehicle: "vehicle",
    compliance: "papers",
    daily: "daily",
    finance: "EMI",
    other: "other",
  },
};

export function bucketLabel(bucket: ExpenseBucket, lang: Lang): string {
  return BUCKET_LABEL[lang]?.[bucket] || BUCKET_LABEL.en[bucket];
}

const HIGH_CONFIDENCE = 0.85;

interface AckInput {
  bucket: ExpenseBucket;
  subcategory?: string | null;
  amountInr: number;
  confidence: number;       // 0..1
  todayBucketTotalInr: number; // running today total for this bucket (incl. just-logged)
  lang: Lang;
}

/**
 * Returns:
 *  - text:       the line to send to the driver.
 *  - shouldSkipAiReply: if true, caller can skip the empathic AI reply
 *                       and just send this ack — saves tokens + keeps
 *                       UX tight when nothing else needs saying.
 */
export function buildExpenseAck(input: AckInput): {
  text: string;
  shouldSkipAiReply: boolean;
} {
  const { bucket, subcategory, amountInr, confidence, todayBucketTotalInr, lang } = input;
  const label = bucketLabel(bucket, lang);
  const sub = (subcategory || "").trim();
  // Only surface subcategory in ack when it adds info beyond the bucket name.
  const subTail =
    sub && sub.toLowerCase() !== bucket && sub.toLowerCase() !== label.toLowerCase()
      ? ` (${sub})`
      : "";

  const amt = `₹${Math.round(amountInr).toLocaleString("en-IN")}`;
  const total = `₹${Math.round(todayBucketTotalInr).toLocaleString("en-IN")}`;

  if (confidence >= HIGH_CONFIDENCE) {
    // Pattern A — confident, mirror in driver's vocabulary.
    if (lang === "hi") {
      return {
        text: `Note कर दिया भाई ✅ ${label}${subTail} ${amt}. आज ${label} का कुल: ${total}.`,
        shouldSkipAiReply: true,
      };
    }
    if (lang === "kn") {
      return {
        text: `Note ಮಾಡಿದೆ ಅಣ್ಣ ✅ ${label}${subTail} ${amt}. ಇವತ್ತಿನ ${label}: ${total}.`,
        shouldSkipAiReply: true,
      };
    }
    return {
      text: `Noted bhai ✅ ${label}${subTail} ${amt}. Today's ${label}: ${total}.`,
      shouldSkipAiReply: true,
    };
  }

  // Pattern B — uncertain. Save with best guess, but offer 1-line switch.
  // The two next-best buckets we propose are bucket-neighbours that
  // semantically overlap most often.
  const altPair = neighbours(bucket);
  const alts = altPair.map((b) => bucketLabel(b, lang)).join(" / ");

  if (lang === "hi") {
    return {
      text:
        `Note कर दिया ✅ ${label}${subTail} ${amt}. ` +
        `अगर ये ${label} नहीं था to bata — ${alts}? "बदलाव ${alts.split(" / ")[0]}" likh de.`,
      shouldSkipAiReply: true,
    };
  }
  if (lang === "kn") {
    return {
      text:
        `Note ಆಯ್ತು ✅ ${label}${subTail} ${amt}. ` +
        `${label} ಅಲ್ಲ ಅಂತಾದರೆ ಹೇಳು — ${alts}? "badlao ${alts.split(" / ")[0]}" anta type maadu.`,
      shouldSkipAiReply: true,
    };
  }
  return {
    text:
      `Noted ✅ ${label}${subTail} ${amt}. ` +
      `If it wasn't ${label}, tell me — ${alts}? Type "change ${alts.split(" / ")[0]}".`,
    shouldSkipAiReply: true,
  };
}

/** Bucket pairs that drivers most often swap. */
function neighbours(b: ExpenseBucket): ExpenseBucket[] {
  switch (b) {
    case "fuel":       return ["vehicle", "daily"];
    case "vehicle":    return ["compliance", "fuel"];
    case "compliance": return ["vehicle", "finance"];
    case "daily":      return ["fuel", "other"];
    case "finance":    return ["compliance", "other"];
    case "other":      return ["daily", "vehicle"];
  }
}

/** Format a per-bucket breakdown line (used by daily/`lekha` summary). */
export function formatBucketBreakdown(
  totals: Partial<Record<ExpenseBucket, number>>,
  lang: Lang,
): string {
  const parts: string[] = [];
  for (const b of EXPENSE_BUCKETS) {
    const v = totals[b] || 0;
    if (v <= 0) continue;
    parts.push(`${bucketLabel(b, lang)} ₹${Math.round(v).toLocaleString("en-IN")}`);
  }
  return parts.join(" · ");
}
