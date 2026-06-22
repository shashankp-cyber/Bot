/**
 * Saathi Kharcha Intelligence
 *
 * Three-layer expense reasoning:
 *
 *   1. PERSONAL OUTLIER  — Compare a fresh expense against the driver's own
 *      30-day rolling median in the same category. >1.5x → flag.
 *
 *   2. PEER BENCHMARK    — Compare against drivers with similar vehicle
 *      (vehicleType, fuelType, age bucket) over the last 30 days. Cohort
 *      must have ≥10 drivers and ≥30 entries to qualify, otherwise we stay
 *      silent (no fake authority).
 *
 *   3. MAINTENANCE KB    — Hard-coded part-cost ranges from public Indian
 *      retail data (BookMyService / GoMechanic / Carwale, Apr 2026). Used
 *      when category=maintenance and a part keyword is detected.
 *
 * The output is a short Hindi/Kannada/English line that the bot can append
 * to its reply. We never block the entry — we just nudge.
 */
import { and, eq, gte, sql, ne } from "drizzle-orm";
import { db } from "../db";
import {
  driverExpenses,
  driverVehicles,
  type Driver,
} from "@shared/schema";

export type SaathiLang = "hi" | "kn" | "en";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const OUTLIER_RATIO = 1.5;          // amount must be >1.5x driver's own median
const MIN_PERSONAL_SAMPLES = 4;     // need at least 4 prior entries to compare
const MIN_COHORT_DRIVERS = 10;      // peer cohort min for honest stats
const MIN_COHORT_ENTRIES = 30;
const PEER_HIGH_RATIO = 1.4;        // expense > 1.4x cohort median = "more than peers"
const PEER_LOW_RATIO = 0.7;         // expense < 0.7x cohort median = "less than peers"

// ============================================
// Vehicle age bucket
// ============================================
function ageBucket(year: number | null): "new" | "mid" | "old" | "unknown" {
  if (!year || year < 1990 || year > 2100) return "unknown";
  const age = new Date().getUTCFullYear() - year;
  if (age <= 3) return "new";
  if (age <= 7) return "mid";
  return "old";
}

// ============================================
// Personal outlier check
// ============================================
export interface PersonalStats {
  median: number | null;
  samples: number;
  ratio: number | null;
}

export async function computePersonalStats(
  driverId: string,
  bucket: string,
  amount: number,
): Promise<PersonalStats> {
  const since = new Date(Date.now() - THIRTY_DAYS_MS);
  const rows = await db
    .select({ amt: driverExpenses.amount })
    .from(driverExpenses)
    .where(
      and(
        eq(driverExpenses.driverId, driverId),
        eq(driverExpenses.bucket, bucket),
        gte(driverExpenses.date, since),
      ),
    );
  const nums = rows
    .map((r) => Number(r.amt))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length < MIN_PERSONAL_SAMPLES) {
    return { median: null, samples: nums.length, ratio: null };
  }
  const median = quickMedian(nums);
  return {
    median,
    samples: nums.length,
    ratio: median > 0 ? amount / median : null,
  };
}

// ============================================
// Peer cohort benchmark
// ============================================
export interface PeerStats {
  median: number | null;
  cohortDrivers: number;
  cohortEntries: number;
  ratio: number | null;
  cohortLabel: string; // "auto/cng/3-7yr"
}

export async function computePeerStats(
  driver: Driver,
  bucket: string,
  amount: number,
): Promise<PeerStats> {
  // Look up the driver's primary vehicle for the cohort key.
  const [vehicle] = await db
    .select({
      vehicleType: driverVehicles.vehicleType,
      fuelType: driverVehicles.fuelType,
      year: driverVehicles.year,
    })
    .from(driverVehicles)
    .where(eq(driverVehicles.driverId, driver.id))
    .limit(1);

  if (!vehicle?.vehicleType) {
    return { median: null, cohortDrivers: 0, cohortEntries: 0, ratio: null, cohortLabel: "" };
  }
  const ageGroup = ageBucket(vehicle.year);
  const cohortLabel = `${vehicle.vehicleType}/${vehicle.fuelType ?? "any"}/${ageGroup}`;

  // Year-bucket SQL filter (3 years window)
  const since = new Date(Date.now() - THIRTY_DAYS_MS);
  const baseWhere = [
    ne(driverExpenses.driverId, driver.id),
    eq(driverExpenses.bucket, bucket),
    gte(driverExpenses.date, since),
    eq(driverVehicles.vehicleType, vehicle.vehicleType),
  ];
  if (vehicle.fuelType) baseWhere.push(eq(driverVehicles.fuelType, vehicle.fuelType));
  if (vehicle.year) {
    if (ageGroup === "new") baseWhere.push(sql`${driverVehicles.year} >= ${new Date().getUTCFullYear() - 3}`);
    else if (ageGroup === "mid") baseWhere.push(
      sql`${driverVehicles.year} BETWEEN ${new Date().getUTCFullYear() - 7} AND ${new Date().getUTCFullYear() - 4}`,
    );
    else if (ageGroup === "old") baseWhere.push(sql`${driverVehicles.year} <= ${new Date().getUTCFullYear() - 8}`);
  }

  const rows = await db
    .select({
      amt: driverExpenses.amount,
      driver: driverExpenses.driverId,
    })
    .from(driverExpenses)
    .innerJoin(driverVehicles, eq(driverVehicles.driverId, driverExpenses.driverId))
    .where(and(...baseWhere));

  const nums = rows.map((r) => Number(r.amt)).filter((n) => Number.isFinite(n) && n > 0);
  const cohortDrivers = new Set(rows.map((r) => r.driver)).size;
  if (cohortDrivers < MIN_COHORT_DRIVERS || nums.length < MIN_COHORT_ENTRIES) {
    return { median: null, cohortDrivers, cohortEntries: nums.length, ratio: null, cohortLabel };
  }
  const median = quickMedian(nums);
  return {
    median,
    cohortDrivers,
    cohortEntries: nums.length,
    ratio: median > 0 ? amount / median : null,
    cohortLabel,
  };
}

// ============================================
// Maintenance Knowledge Base (Apr 2026 retail INR)
// ============================================
//
// Sources (manually curated): BookMyService, GoMechanic, Carwale spares.
// Ranges are min–max for labour+parts at organised garages. Roadside cheaper.
// Keep small & cited; expand only when we have a verified source.
interface PartRange {
  keywords: RegExp;
  carPetrol?: [number, number];
  carDiesel?: [number, number];
  auto?: [number, number];
  bike?: [number, number];
  note?: string;
}
const MAINT_KB: PartRange[] = [
  {
    keywords: /\bclutch( plate)?\b|क्लच|ಕ್ಲಚ್/i,
    carPetrol: [4500, 9000],
    carDiesel: [6000, 12000],
    auto: [1800, 3500],
    bike: [800, 2500],
    note: "labour + plate set",
  },
  {
    keywords: /\bbrake( pad| shoe)?s?\b|ब्रेक|ಬ್ರೇಕ್/i,
    carPetrol: [1500, 4500],
    carDiesel: [1800, 5000],
    auto: [600, 1500],
    bike: [400, 1200],
    note: "front pair",
  },
  {
    keywords: /\bbattery\b|बैटरी|ಬ್ಯಾಟರಿ/i,
    carPetrol: [4500, 9500],
    carDiesel: [5500, 11000],
    auto: [3500, 6500],
    bike: [1500, 3500],
    note: "with old exchange",
  },
  {
    keywords: /\btyres?|टायर|ಟೈರ್/i,
    carPetrol: [3500, 7500],
    carDiesel: [4000, 8500],
    auto: [1800, 3500],
    bike: [1500, 3500],
    note: "per tyre",
  },
  {
    keywords: /\boil( change)?|engine oil|तेल|ಎಣ್ಣೆ/i,
    carPetrol: [2200, 4500],
    carDiesel: [2800, 5500],
    auto: [600, 1200],
    bike: [350, 900],
    note: "service + oil",
  },
  {
    keywords: /\bservice|सर्विस|ಸರ್ವಿಸ್/i,
    carPetrol: [3500, 8000],
    carDiesel: [4500, 10000],
    auto: [1200, 2500],
    bike: [600, 1500],
    note: "general service",
  },
  {
    keywords: /\bac (gas|repair|service)|एसी|ಎಸಿ/i,
    carPetrol: [1800, 4500],
    carDiesel: [1800, 4500],
  },
  {
    keywords: /\bsuspension|शॉक|ಸಸ್ಪೆನ್ಶನ್/i,
    carPetrol: [4000, 9000],
    carDiesel: [5000, 11000],
    auto: [1500, 3000],
    bike: [1000, 2500],
  },
];

export interface MaintBenchmark {
  found: boolean;
  partLabel: string;
  rangeMin: number;
  rangeMax: number;
  position: "low" | "fair" | "high";
}

export function lookupMaintenanceRange(
  description: string | null,
  amount: number,
  vehicleType?: string | null,
  fuelType?: string | null,
): MaintBenchmark | null {
  if (!description) return null;
  for (const part of MAINT_KB) {
    if (!part.keywords.test(description)) continue;
    const range = pickRange(part, vehicleType, fuelType);
    if (!range) continue;
    const [lo, hi] = range;
    let position: MaintBenchmark["position"] = "fair";
    if (amount < lo * 0.85) position = "low";
    else if (amount > hi * 1.15) position = "high";
    const partLabel = part.keywords.source.split("|")[0].replace(/\\b|\(|\)|\?/g, "").trim();
    return { found: true, partLabel, rangeMin: lo, rangeMax: hi, position };
  }
  return null;
}

function pickRange(p: PartRange, vt?: string | null, ft?: string | null): [number, number] | null {
  const v = (vt || "").toLowerCase();
  const f = (ft || "").toLowerCase();
  if (v.includes("auto") && p.auto) return p.auto;
  if (v.includes("bike") && p.bike) return p.bike;
  if (v.includes("car") || v === "ev_car") {
    if (f === "diesel" && p.carDiesel) return p.carDiesel;
    if (p.carPetrol) return p.carPetrol;
  }
  return p.carPetrol || p.auto || p.bike || null;
}

// ============================================
// Top-level: build a one-line nudge for an expense
// ============================================
export interface KharchaInsight {
  text: string;          // Pre-localised line for the bot to append
  severity: "info" | "warn" | "alert";
  reason: "personal_high" | "personal_low" | "peer_high" | "peer_low" | "kb_high" | "kb_low" | "kb_fair" | "none";
}

export async function buildKharchaInsight(
  driver: Driver,
  bucket: string,
  amount: number,
  description: string | null,
  lang: SaathiLang,
): Promise<KharchaInsight | null> {
  // Personal first — most reliable signal because it's the driver's own data.
  const personal = await computePersonalStats(driver.id, bucket, amount);
  if (personal.ratio && personal.ratio >= OUTLIER_RATIO) {
    return {
      severity: "warn",
      reason: "personal_high",
      text: localPersonalHigh(lang, bucket, amount, personal.median!, personal.ratio),
    };
  }

  // Maintenance KB next — fires for the `vehicle` bucket (repair/service/etc).
  if (bucket === "vehicle") {
    // Look up driver's vehicle for KB lookup
    const [vehicle] = await db
      .select({
        vehicleType: driverVehicles.vehicleType,
        fuelType: driverVehicles.fuelType,
      })
      .from(driverVehicles)
      .where(eq(driverVehicles.driverId, driver.id))
      .limit(1);
    const kb = lookupMaintenanceRange(description, amount, vehicle?.vehicleType, vehicle?.fuelType);
    if (kb?.found) {
      return {
        severity: kb.position === "high" ? "alert" : "info",
        reason: kb.position === "high" ? "kb_high" : kb.position === "low" ? "kb_low" : "kb_fair",
        text: localKb(lang, kb, amount),
      };
    }
  }

  // Peer cohort fallback.
  const peer = await computePeerStats(driver, bucket, amount);
  if (peer.ratio && peer.median) {
    if (peer.ratio >= PEER_HIGH_RATIO) {
      return {
        severity: "warn",
        reason: "peer_high",
        text: localPeerHigh(lang, bucket, amount, peer),
      };
    }
    if (peer.ratio <= PEER_LOW_RATIO) {
      return {
        severity: "info",
        reason: "peer_low",
        text: localPeerLow(lang, bucket, amount, peer),
      };
    }
  }
  return null;
}

// ============================================
// Localisation
// ============================================
// 6-bucket vocabulary used by the bot's reply lines. Keys are buckets:
// fuel | vehicle | compliance | daily | finance | other.
const CAT_HI: Record<string, string> = {
  fuel: "तेल/petrol", vehicle: "गाड़ी का काम", compliance: "कागज़़",
  daily: "रोज़़ के खर्च", finance: "EMI/किस्त", other: "kharcha",
};
const CAT_KN: Record<string, string> = {
  fuel: "ಪೆಟ್ರೋಲ್", vehicle: "ಗಾಡಿ ಕೆಲಸ", compliance: "ಕಾಗದ",
  daily: "ರೋಜ್ ಖರ್ಚು", finance: "EMI/ಕಿಸ್ತು", other: "ಖರ್ಚು",
};
function catLabel(lang: SaathiLang, c: string): string {
  if (lang === "hi") return CAT_HI[c] || c;
  if (lang === "kn") return CAT_KN[c] || c;
  return c;
}
function inr(n: number): string {
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}

function localPersonalHigh(lang: SaathiLang, cat: string, amt: number, median: number, ratio: number): string {
  const c = catLabel(lang, cat);
  const x = ratio.toFixed(1);
  if (lang === "hi") return `भाई, ये ${c} का ${inr(amt)} thoda zyada है — पिछले 30 दिन का median ${inr(median)} था (${x}x). सब ठीक है?`;
  if (lang === "kn") return `ಅಣ್ಣ, ಈ ${c} ${inr(amt)} ಸ್ವಲ್ಪ ಜಾಸ್ತಿ — ಕಳೆದ 30 ದಿನದ median ${inr(median)} (${x}x). ಎಲ್ಲ ಸರಿನಾ?`;
  return `Bhai, this ${c} ${inr(amt)} is on the high side — your 30-day median is ${inr(median)} (${x}x). All ok?`;
}

function localPeerHigh(lang: SaathiLang, cat: string, amt: number, p: PeerStats): string {
  const c = catLabel(lang, cat);
  const m = inr(p.median!);
  if (lang === "hi") return `तेरे जैसे ${p.cohortDrivers} bhaiyon का ${c} median ${m} है — तेरा ${inr(amt)} थोड़ा ज़्यादा।`;
  if (lang === "kn") return `ನಿನ್ನಂತಹ ${p.cohortDrivers} ಡ್ರೈವರ್‌ಗಳ ${c} median ${m} — ನಿನ್ನದು ${inr(amt)} ಸ್ವಲ್ಪ ಜಾಸ್ತಿ.`;
  return `${p.cohortDrivers} drivers like you spend median ${m} on ${c} — yours ${inr(amt)} is on the higher side.`;
}

function localPeerLow(lang: SaathiLang, cat: string, amt: number, p: PeerStats): string {
  const c = catLabel(lang, cat);
  const m = inr(p.median!);
  if (lang === "hi") return `बढ़िया — तेरे जैसे ${p.cohortDrivers} bhaiyon का ${c} median ${m} है, तू कम में निपटा।`;
  if (lang === "kn") return `ಶಬ್ಬಾಶ್ — ನಿನ್ನಂತಹ ${p.cohortDrivers} ಡ್ರೈವರ್‌ಗಳ ${c} median ${m}, ನೀನು ಕಡಿಮೆ ಯಲ್ಲೇ ಮುಗಿಸಿದೆ.`;
  return `Nice — peer median for ${c} is ${m} across ${p.cohortDrivers} drivers, you spent less.`;
}

function localKb(lang: SaathiLang, kb: MaintBenchmark, amt: number): string {
  const range = `${inr(kb.rangeMin)}–${inr(kb.rangeMax)}`;
  if (kb.position === "high") {
    if (lang === "hi") return `भाई, ${kb.partLabel} का market rate ${range} है — तेरा ${inr(amt)} ज़्यादा लग रहा। दूसरे garage से quote ले ले।`;
    if (lang === "kn") return `ಬಿಡಿಭಾಗಗಳ ಬೆಲೆ, ${kb.partLabel} market rate ${range} — ನಿನ್ನದು ${inr(amt)} ಜಾಸ್ತಿ ಕಾಣ್ತಿದೆ. ಬೇರೆ garage ಯಲ್ಲಿ ಕೇಳು.`;
    return `Bhai, market rate for ${kb.partLabel} is ${range} — your ${inr(amt)} looks high. Get a second quote.`;
  }
  if (kb.position === "low") {
    if (lang === "hi") return `अच्छा rate मिला — ${kb.partLabel} का market ${range}, तू ${inr(amt)} में निपटा।`;
    if (lang === "kn") return `ಒಳ್ಳೆ rate — ${kb.partLabel} market ${range}, ನೀನು ${inr(amt)} ಯಲ್ಲೇ ಮುಗಿಸಿದೆ.`;
    return `Good rate — market for ${kb.partLabel} is ${range}, you got it for ${inr(amt)}.`;
  }
  if (lang === "hi") return `${kb.partLabel} ${inr(amt)} — market range (${range}) के अंदर है, सही है।`;
  if (lang === "kn") return `${kb.partLabel} ${inr(amt)} — market range (${range}) ಒಳಗೆ ಇದೆ, ಸರಿ.`;
  return `${kb.partLabel} ${inr(amt)} — within market range (${range}), fair.`;
}

// ============================================
// Helpers
// ============================================
function quickMedian(nums: number[]): number {
  const arr = [...nums].sort((a, b) => a - b);
  const n = arr.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? arr[(n - 1) / 2] : (arr[n / 2 - 1] + arr[n / 2]) / 2;
}
