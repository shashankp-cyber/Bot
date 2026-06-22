# Zeroleap FMS — Codebase Fix Plan & Driver Standalone Vision

> **Status:** Active — Implementation Roadmap  
> **Created:** 3 March 2026  
> **Last Updated:** 3 March 2026  
> **Stakeholders:** Ashish (Founder), Copilot Agent  
> **Branch:** `staging`

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Part A — Critical Bug Fixes (P0–P3)](#2-part-a--critical-bug-fixes-p0p3)
3. [Part B — Driver Standalone Vision ("Digital Khata")](#3-part-b--driver-standalone-vision-digital-khata)
4. [Part C — Implementation Phases](#4-part-c--implementation-phases)
5. [Part D — Data Model Changes](#5-part-d--data-model-changes)
6. [Part E — Technical Specifications](#6-part-e--technical-specifications)

---

## 1. Executive Summary

### Context
Full codebase audit on 3 March 2026 revealed 6 CRITICAL, 12 HIGH severity issues, plus
a fundamental product gap: **standalone drivers (not associated with any org) land on a
broken fleet dashboard and have no path to the personal dashboard that actually works
for them.**

### Two Tracks

| Track | What | Why |
|-------|------|-----|
| **Track A** | Security & bug fixes | The platform is live with Razorpay LIVE keys. These are non-negotiable. |
| **Track B** | Driver standalone experience ("Digital Khata") | This is the SaaS growth engine. Free drivers → engagement → fleet owner upsell. |

### Success Metric
A standalone driver should be able to sign up, skip fleet onboarding, and within
60 seconds be logging their first day's earnings from Uber/Ola/Rapido. No friction.
No confusion. No broken empty dashboards.

---

## 2. Part A — Critical Bug Fixes (P0–P3)

### P0 — MUST FIX BEFORE ANY NEW FEATURE WORK

| # | Bug | File(s) | Fix | Effort |
|---|-----|---------|-----|--------|
| A1 | **No CORS middleware** — any website can call our API with user cookies | `server/index.ts` | Add `cors()` middleware with `origin: ['https://staging-zeroleap.carvach.in', 'https://fleet.carvach.in', 'http://localhost:5000']`, `credentials: true` | 15 min |
| A2 | **Token refresh drops organizationId + isSuperAdmin** — after refresh, admin loses org context, all org-scoped queries break | `server/routes.ts` L362-395 | In refresh-token handler, re-fetch user from DB (admins or drivers table based on `userType`), rebuild full token payload including `organizationId` and `isSuperAdmin` | 20 min |
| A3 | **`assignment.vehicleId` crash** — charging session POST with endSoc crashes because `assignment` variable doesn't exist in scope | `server/routes.ts` L4151-4157 | Replace `assignment.vehicleId` with `todayAttendance.vehicleId` (the correct variable in scope) | 2 min |
| A4 | **PUT/DELETE routes never verify org ownership** — Admin A in Org 1 can update/delete Org 2's records by guessing record ID | `server/routes.ts` (22+ endpoints) | Add `AND eq(table.organizationId, orgId)` to WHERE clause of every PUT/DELETE. Create helper `verifyOrgOwnership(table, recordId, orgId)` | 2-3 hrs |

### P1 — FIX THIS WEEK

| # | Bug | File(s) | Fix | Effort |
|---|-----|---------|-----|--------|
| A5 | **No rate limiting on OTP** — SMS bombing possible, costs money | `server/routes.ts` (send-otp, verify-otp) | Add `express-rate-limit`: 5 OTP requests per phone per 15 min, 20 verify attempts per IP per 15 min | 30 min |
| A6 | **Driver can inject arbitrary org via header** — `/api/driver/customers` reads `x-organization-id` header without validation | `server/routes.ts` (driver customer routes) | Validate header org against `driverOrganizations` table — driver must actually belong to that org | 30 min |
| A7 | **Analytics/revenue dashboards leak cross-org data** — some endpoints don't filter by `organizationId` | `server/routes.ts` (analytics, revenue) | Add `organizationId` filter to all analytics queries | 1 hr |
| A8 | **Leave requests not org-scoped** — no `organizationId` on leave_requests table/queries | `shared/schema.ts`, `server/routes.ts` | Add `organizationId` column to `driver_leave_requests`, scope all queries | 45 min |
| A9 | **V1 attendance endpoints not org-scoped** — legacy routes lack org filters | `server/routes.ts` | Add org filter to legacy attendance queries | 30 min |

### P2 — FIX THIS SPRINT

| # | Bug | File(s) | Fix | Effort |
|---|-----|---------|-----|--------|
| A10 | **Razorpay webhook raw body** — `express.json()` parses before webhook route, signature verification uses re-stringified body | `server/index.ts`, `server/routes.ts` | Use `express.raw()` middleware for webhook route, or capture raw body via `verify` callback in `express.json()` | 30 min |
| A11 | **Capacitor hardcoded to staging** — production APK points to staging URL, `allowMixedContent: true` | `capacitor.config.ts` | Create env-based config: `process.env.APP_SERVER_URL` or build-time switch | 15 min |
| A12 | **Webhook idempotency** — duplicate Razorpay webhooks create duplicate billing records | `server/routes.ts` (webhook handler) | Check `razorpayPaymentId` uniqueness before inserting billing record (upsert or skip) | 30 min |
| A13 | **`secure` cookie flag may not work** — `process.env.NODE_ENV` may not be set to `'production'` on Railway | `server/routes.ts`, `server/index.ts` | Set `NODE_ENV=production` in Railway env vars, or use `process.env.RAILWAY_ENVIRONMENT === 'production'` as check | 5 min |

### P3 — TECHNICAL DEBT (Ongoing)

| # | Issue | Fix | Effort |
|---|-------|-----|--------|
| A14 | **6337-line routes.ts monolith** | Split into: `routes/auth.ts`, `routes/admin.ts`, `routes/driver.ts`, `routes/billing.ts`, `routes/superAdmin.ts`, etc. | 4-6 hrs |
| A15 | **No database indexes** on `organizationId`, `driverId`, `status`, `createdAt` columns | Add indexes to all heavily-queried foreign keys | 30 min |
| A16 | **No input validation** — relies on Drizzle type coercion only | Add Zod schemas for all POST/PUT request bodies | 3-4 hrs |
| A17 | **No automated tests** | Start with critical paths: auth flow, billing flow, org ownership checks | 2-3 days |
| A18 | **No audit trail** — no logging of who changed what | Add `audit_log` table + middleware to log mutations | 1-2 days |
| A19 | **Hard deletes everywhere** — no soft delete, no data recovery | Add `is_active`/`deleted_at` pattern to key tables (vehicles, drivers, trips) | 1 day |
| A20 | **JWT has no revocation** — 7-day token, no way to force-logout | Add token blacklist table or switch to short-lived tokens + refresh token rotation | 1 day |

---

## 3. Part B — Driver Standalone Vision ("Digital Khata")

### 3.1 The Problem

Today, when a gig driver signs up for Zeroleap:
1. They complete onboarding (personal info, docs, face registration)
2. They land on `/driver-dashboard` — the **fleet dashboard**
3. Every section shows zeros/empty (no org, no vehicles, no geofences, no assignments)
4. There's **no visible link** to `/my-dashboard` (the personal dashboard)
5. Result: Driver opens app once, sees nothing useful, uninstalls

Meanwhile, what the driver actually NEEDS:
- "How much did I make today across Uber + Ola + Rapido?"
- "How much am I spending on fuel, EMI, tolls?"
- "Am I actually making a profit or losing money?"
- "Which platform pays me the most per km?"

### 3.2 The Insight: "Digital Khata" (Digital Account Book)

In India, every auto-rickshaw driver and cab driver keeps a physical **khata** (ledger) — 
or more commonly, keeps no records at all and has NO IDEA if they're profitable.

**Zeroleap's standalone driver product = Digital Khata.**

The pitch: *"You give Uber 25% commission. You spend ₹500/day on CNG. Your EMI is ₹15,000/month. 
After everything... are you making money? Zeroleap tells you in 30 seconds a day."*

### 3.3 Why Not Track Individual Trips?

We considered tracking each individual Uber/Ola trip. Problems:

| Approach | Why It Fails |
|----------|-------------|
| **Screenshot OCR per trip** | 15-20 trips/day = 15-20 screenshots. No driver will do this. Different formats per app. OCR is unreliable. |
| **SMS parsing** | Requires SMS permission (privacy concern). Different formats per platform. Breaks when they change templates. |
| **Platform API integration** | Uber/Ola/Rapido don't offer driver-side APIs. Would need partnerships we don't have. |
| **Bank statement import** | Promising for future, but complex (UPI parsing, categorization). Phase 3 feature. |
| **Manual per-trip logging** | Too tedious. Driver does 15+ trips/day. Will abandon in 2 days. |

### 3.4 The "Daily Earnings Log" Approach (Winner)

**The driver logs ONE entry per platform per day.** Not per trip. Per day.

```
End of shift → Open Zeroleap → "Log Today's Earnings"

┌─────────────────────────────────────┐
│  📝 Log Earnings — 3 March 2026     │
│                                     │
│  Platform:  [Uber ▼]               │
│  Trips:     [12     ]              │
│  Earnings:  [₹ 2,400]              │
│  Incentive: [₹ 200  ]  (optional)  │
│                                     │
│  📸 [Attach Screenshot]  (optional) │
│                                     │
│  [Save]  [+ Add Another Platform]   │
└─────────────────────────────────────┘
```

**Why this works:**
- Takes 30 seconds, not 30 minutes
- Driver can log 2-3 platforms in under a minute
- Screenshot is optional proof (for their own records)
- We auto-calculate commission based on known platform rates
- We already have `driverPersonalTrips.earnings` + `cluster_photo_url` + `ai_extracted_data`

### 3.5 Platform Commission Knowledge Base

Pre-populated, driver-customizable:

| Platform | Default Commission | Type | Notes |
|----------|-------------------|------|-------|
| Uber | 25% | Percentage of fare | Driver can customize |
| Ola | 25% | Percentage of fare | |
| Rapido | 15% | Percentage of fare | Bike taxi, lower commission |
| Namma Yatri | 0% | Open platform | Subscription model = fixed monthly fee |
| BluSmart | 0% (salary) | Fixed salary | Different model entirely |
| InDrive | 10% | Percentage | Negotiated fares |
| Own/Private | 0% | No platform | Direct clients, wedding bookings, etc. |
| Custom | Configurable | % or fixed | For platforms we don't know about |

### 3.6 The Complete Standalone Driver Experience

#### A. Home Screen ("My Khata")

```
┌─────────────────────────────────────────┐
│  🟢 Zeroleap           Ashish ▼        │
│                                         │
│  ┌─────────────────────────────────┐   │
│  │  TODAY — 3 March 2026           │   │
│  │                                  │   │
│  │  Earned    ₹ 2,600    12 trips  │   │
│  │  Spent     ₹ 480      (fuel)    │   │
│  │  ─────────────────────          │   │
│  │  Net       ₹ 2,120    ✅        │   │
│  └─────────────────────────────────┘   │
│                                         │
│  This Month: ₹ 38,400 earned           │
│  vs Last Month: ₹ 35,200 (+9%)         │
│                                         │
│  ┌──────────────┐ ┌──────────────┐     │
│  │ + Log Earning │ │ + Log Expense│     │
│  └──────────────┘ └──────────────┘     │
│                                         │
│  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━   │
│  [🏠 Home] [📊 Stats] [🚗 Vehicle]    │
│  [📄 Docs]  [⚙ More]                  │
└─────────────────────────────────────────┘
```

#### B. Stats Tab ("Where's My Money?")

| Insight | What It Shows |
|---------|--------------|
| **Platform Breakdown** | Pie chart: Uber 60%, Ola 30%, Rapido 10% of earnings |
| **Per-KM Earnings** | "You earn ₹18/km on Uber vs ₹15/km on Ola" (if distance logged) |
| **Expense Categories** | Bar chart: Fuel 45%, EMI 30%, Maintenance 10%, Food 8%, Other 7% |
| **Daily Trend** | Line chart of net profit over last 30 days |
| **Best Day** | "Saturdays are your best: avg ₹3,200 net" |
| **Monthly P&L** | Revenue vs Expenses waterfall chart |
| **Platform Comparison** | Side-by-side: trips, earnings, per-trip avg for each platform |

#### C. Vehicle Tab ("My Gaadi")

Standalone drivers OWN, FINANCE, or RENT their vehicle. The vehicle is their biggest
asset AND their biggest expense. Most drivers have NO IDEA what their vehicle actually
costs them per month.

| Feature | Detail |
|---------|--------|
| **Vehicle Info** | Make, model, fuel type, registration number, photo |
| **Ownership Type** | Owned / Financed (EMI) / Rented / Leased — triggers different tracking |
| **EMI Tracker** | Monthly EMI, total paid so far, remaining amount, months left, payoff countdown: "Vehicle is YOURS in 14 months!" |
| **Total Cost Dashboard** | Monthly: EMI + Fuel + Maintenance + Insurance + Permit = ₹X. "Your vehicle costs you ₹850/day" |
| **Fuel/Charging Log** | Quick-log fuel fills (liters, cost, odometer) → auto-calculate cost/km, cost/trip |
| **Mileage Tracker** | Plot fuel efficiency over time. Alert: "Mileage dropped 15% — service needed?" |
| **Insurance** | Policy number, expiry date, premium amount, renewal reminder (30/15/7 days) |
| **Maintenance Log** | Date, type (oil change, tyre, battery, etc.), cost, receipt photo, next due |
| **Documents** | RC, insurance copy, permit, fitness certificate — with expiry alerts |
| **Cost of Ownership** | Lifetime: Total EMI paid + fuel + maintenance + insurance. Break-even analysis. |
| **"Should I Switch?"** | (Pro/AI): "Your CNG cost is ₹3.2/km. An EV would cost ₹1.1/km. Savings: ₹18K/month" |

#### C.1 Vehicle Condition Proof ("Meri Gaadi Ka Saboot" — THE VIRAL FEATURE)

**The Problem:**
Fleet owners give vehicles to drivers. When the vehicle comes back, owner says
"you scratched the bumper" or "this dent wasn't here" and deducts ₹5,000-50,000
from the driver's salary. **The driver has ZERO proof of pre-existing damage.**

This is ENDEMIC in India. Every fleet driver has been cheated this way at least once.
Drivers talk about it in every auto stand, every driver WhatsApp group.

**The Solution:**
```
Driver takes vehicle → Opens Zeroleap → "📸 Vehicle Inspection"
→ Takes 4-angle photos (front, rear, left, right) + close-ups of any damage
→ System stores: timestamped + GPS-tagged + face-verified photos
→ Driver returns vehicle → Does another 4-angle inspection
→ Owner claims damage → Driver shows side-by-side: "Here's before, here's after"
```

**We ALREADY have the infrastructure:**
- 4-angle vehicle photo capture exists in the attendance check-out flow
- Face verification exists (proves it's the driver, not someone else)
- GPS + timestamp exists (proves location and time)
- Cloudflare R2 stores the images
- All we need: a standalone "Vehicle Inspection" feature outside the fleet flow

**Features:**
| Feature | Detail |
|---------|--------|
| **Pre-trip Inspection** | 4-angle photos + close-up of existing damage |
| **Post-trip Inspection** | Same 4 angles + any new damage |
| **Side-by-side Compare** | Before/after slider view |
| **Damage Annotation** | Tap on photo to circle/highlight damage areas |
| **Timestamped + GPS** | Tamper-proof evidence (stored with metadata) |
| **Face Verified** | Optional: selfie proves the driver did the inspection |
| **Share as PDF** | Generate report: "Vehicle Inspection Report — [Date] — [Driver] — [Vehicle]" |
| **Accident Documentation** | Immediate post-accident photo capture flow with location + time + weather |

**For accidents specifically:**
- "🚨 Report Accident" button (always accessible)
- Guided photo flow: front damage, side damage, surroundings, other vehicle, road conditions
- Auto-captures: GPS coordinates, timestamp, weather (API)
- Insurance claim helper: generates formatted report with all photos + details
- Stored permanently, never auto-deleted

**Why this goes VIRAL:**
- Driver gets cheated → uses Zeroleap proof → wins dispute
- Tells 10 other drivers at auto stand / WhatsApp group
- Word-of-mouth acquisition cost: ₹0
- "Zeroleap saved me ₹15,000" = authentic testimonial
- Fleet owners see drivers using it → realize they need organized fleet management → sign up

#### D. Documents Tab ("Papers Ready")

| Feature | Detail |
|---------|--------|
| **DL Expiry Alert** | 30/15/7 day reminders |
| **Vehicle RC** | Upload, expiry tracking |
| **Insurance** | Upload, expiry tracking |
| **Permit** | Upload, expiry tracking |
| **PAN/Aadhaar** | Stored securely for tax reference |
| **Badge/ID** | Platform-specific driver IDs (Uber badge, Ola ID) |

#### E. Goals Tab ("Mera Sapna" — My Dream)

Not just "earn ₹50K" — life goals that give drivers a REASON to log daily.

| Goal Type | Example | How It Works |
|-----------|---------|-------------|
| **Monthly Earnings** | "Earn ₹50,000 this month" | Progress bar + pace from daily earnings |
| **Monthly Savings** | "Save ₹15,000 this month" | Earnings minus expenses, auto-calculated |
| **Debt Payoff** | "Pay off vehicle loan (₹2.8L remaining)" | Links to EMI tracker, countdown to ownership |
| **Emergency Fund** | "Build ₹50,000 emergency fund" | Tracks monthly surplus allocated to savings |
| **Life Goal** | "Save ₹3L for daughter's school admission by Dec 2027" | Long-term goal with monthly milestones |
| **Vehicle Purchase** | "Save ₹1.5L down payment for new car" | Target amount + timeline + monthly needed |
| **Insurance** | "Get health insurance for family" | Checklist goal + cost research |
| **Daily Trips** | "Complete 15 trips/day" | Simple daily counter |

**Why life goals matter for retention:**
- "Earn ₹50K" is abstract. "Save for Priya's school" is emotional.
- Driver opens app on lazy morning → sees "₹32K saved of ₹3L for Priya" → goes to work.
- This is the Zerodha Coin "goal" feature but for drivers.
- Life goals = daily app opens = data = better AI insights = stickiness

**AI Goal Coach integration:**
- Monthly check-in: "You saved ₹12K last month vs ₹15K target. Expense on food increased by ₹2K. Cut back ₹50/day?" 
- Milestone celebrations: "🎉 50% of Priya's school fund done! 9 months ahead of schedule!"
- Contextual: knows about EMI, knows about family size, knows about expense patterns

#### F. More Tab

| Feature | Detail |
|---------|--------|
| **Profile** | Name, phone, city, photo, languages, family size |
| **My Fleets** | List of orgs they belong to, join new fleet |
| **Vehicle Inspection** | Standalone 4-angle vehicle condition capture (not tied to fleet check-in) |
| **Export Data** | Download monthly PDF/CSV of earnings & expenses |
| **Tax Summary** | Annual totals for income tax filing (TDS, advance tax quarters) |
| **Subscription** | Free vs Pro (₹199/mo) comparison, upgrade flow |
| **Referral** | Share CarVach with other drivers ("₹100 credit for both") |
| **Support** | Help, FAQ, contact |

### 3.7 Bottom-Up GTM Strategy

**The thesis: Drivers first. Fleet owners follow the drivers.**

Traditional fleet SaaS: Sell to fleet owner (top-down) → Owner forces drivers to use it.
Problem: High CAC, long sales cycle, drivers hate the app, low engagement.

**Zeroleap play: Give drivers a tool they WANT (bottom-up) → Fleet owners come naturally.**

```
STAGE 1: ACQUIRE — Driver Downloads Free App (Month 1-6)
  Driver installs → Signs up → Starts logging earnings
  Takes vehicle photos for condition proof
  Tracks EMI, fuel, maintenance, documents
  Sets life goals ("save for Priya's school")
  ALL of this is FREE, forever.
  
  Channels: Auto-stand word of mouth, driver WhatsApp groups,
  testimonials ("Zeroleap saved me ₹15K in false damage claim")
  
STAGE 2: ENGAGE — Driver Builds History (Month 1-3 per driver)
  Daily push: "You earned ₹2,600 today. Log it?"
  Weekly summary: "₹15,800 earned, ₹4,200 spent. Net: ₹11,600"
  Goal tracking: "78% to your ₹50K goal. 🔥 12-day logging streak!"
  Document alerts: "DL expires in 15 days"
  AI insights (Pro): "Uber pays ₹22/hr vs Ola ₹18/hr for you"
  
  Result: Driver has 3 months of organized financial history.
  
STAGE 3: THE BRIDGE — Driver Joins Fleet WITH Data (Organic)
  Fleet owner adds driver by phone → Driver already on Zeroleap
  Fleet owner gets: pre-registered driver with face data, documents,
  verified identity, organized history
  
  OR: Driver shows fleet owner their Zeroleap report
  → Owner: "I wish ALL my drivers had this"
  → Owner signs up for fleet management
  
STAGE 4: MONETIZE — Three Revenue Streams
  
  B2C Direct: Driver pays ₹199/month (Pro)
    - 100K free drivers × 8% Pro conversion = 8,000 × ₹199 = ₹15.92L/month
  
  B2C Ex-Fleet: Driver leaves fleet → loses Pro → subscribes personally
    - 2,000 ex-fleet drivers × ₹199 = ₹3.98L/month
  
  B2B: Fleet owner pays ₹250/vehicle/month (drivers get Pro FREE while in fleet)
    - 100 fleet owners × 50 vehicles avg = 5,000 × ₹250 = ₹12.5L/month
  
  Combined: ₹32.4L/month at 100K drivers + 100 fleet owners
  Infrastructure cost: ~₹50K/month
  Margin: 97%
  
  THE DRIVER BASE IS THE MOAT.
  FLEET DRIVERS WHO LEAVE BECOME ₹199 SUBSCRIBERS.
```

**Why bottom-up wins:**
| Top-Down (Traditional) | Bottom-Up (Zeroleap) |
|----------------------|---------------------|
| Sell to fleet owner first | Sell to nobody — drivers adopt free |
| 3-6 month sales cycle | 0 sales cycle — organic adoption |
| Owner forces drivers onto platform | Drivers CHOOSE the platform |
| Driver hates the app (surveillance tool) | Driver loves the app (empowerment tool) |
| CAC: ₹5,000-50,000 per fleet | CAC: ~₹0 (word of mouth) |
| Churn: owner cancels → lose all drivers | Churn-proof: drivers stay even if owner leaves |
| Data: what owner wants to see | Data: what driver needs to see (and owner benefits too) |

**The vehicle condition proof is the viral trigger:**
- Driver gets cheated on false damage claim → someone tells them about Zeroleap
- Driver starts using vehicle inspection → saves ₹15K on next dispute
- Tells every driver at the auto stand
- WhatsApp group: "Bhai ye app use kar, owner ka drama khatam" (Use this app, owner's drama ends)
- Zero marketing spend required for initial traction

### 3.8 Why This Wins

| Competitor | What They Do | Why Zeroleap Wins |
|------------|-------------|-------------------|
| **Uber/Ola native app** | Shows their platform only | We show ALL platforms together |
| **Khatabook/OkCredit** | Generic business ledger | We're purpose-built for drivers |
| **Excel/Notes** | Manual, no insights | We auto-calculate profit, trends, comparisons |
| **Nothing (most drivers)** | No tracking at all | Low bar to beat — any tracking > no tracking |
| **Fleet SaaS (competitors)** | Top-down, owner-focused | We start with drivers — the actual users |
| **Google Photos** | Generic photo storage | We have timestamped, GPS-tagged, face-verified vehicle condition proof |

### 3.9 Screenshot AI — The Primary Earnings Flow

**Screenshot extraction is NOT a Phase 3 feature. It IS the product.**

Every ride-hailing app (Uber, Ola, Rapido, Namma Yatri) has a daily/weekly earnings
summary screen that shows total trips, earnings, incentives, online hours — in a clean
card layout that GPT-4o can parse with 95%+ accuracy.

#### The Flow:
```
Driver finishes shift → Opens Uber → Screenshots "Today's Earnings" page
→ Opens Zeroleap → Taps "📸 Snap Earnings" (big green CTA)
→ Selects screenshot → AI extracts in 2 seconds:
   { platform: "uber", trips: 12, earnings: 2400, incentive: 200, hours: 8.5 }
→ Form auto-fills → Driver confirms/edits → Save
→ Done in 10 seconds.
```

#### Primary CTA (on home screen):
```
[📸 Snap Earnings]    ← Big, green, primary
[✏️  Enter Manually]   ← Text link below (fallback)
```

#### AI Prompt (Exact):
```
Extract the following from this ride-hailing earnings screenshot:
- platform (uber/ola/rapido/namma_yatri/other)
- total_trips (integer)
- total_earnings (number in INR)
- incentives (number in INR, 0 if not shown)
- online_hours (decimal, null if not shown)
- date (if visible)

Return JSON only. If you cannot extract a field, set it to null.
```

#### Cost Model:
| Plan | AI Screenshots/month | Cost to us | Price to driver |
|------|---------------------|------------|----------------|
| **Free** | 5/month (trial) | ₹4.25 | ₹0 |
| **Pro** | 200/month (~6/day) | ₹170 | ₹199/month |
| **Fleet** | Unlimited (fleet pays) | Included in ₹250/vehicle | ₹0 (fleet subsidizes) |

At ₹0.85/screenshot (GPT-4o vision), Pro at ₹199 is 91.5% margin on AI usage.

#### Also: AI Receipt Scanner (Expenses)
- Snap photo of fuel bill, maintenance receipt, toll receipt
- AI extracts: amount, date, vendor, category
- Auto-creates expense entry
- Uses existing `ai_extracted_data` jsonb column + `receipt_url`
- Same token pool as earnings screenshots

#### Never:
- We will NOT parse individual trip screenshots (only daily/weekly summary)
- We will NOT require SMS permissions
- We will NOT integrate with platform APIs (unless partnerships happen)

### 3.10 AI Goal Coach — With Guardrails

Drivers set monthly earnings goals. AI helps track and adjust with **safety guardrails**.

#### Goal Tracker UI:
```
┌──────────────────────────────────────────┐
│  🎯 March Goal: ₹50,000                  │
│  ██████████████░░░░░░  ₹38,400 (76.8%)   │
│                                           │
│  📊 Pace: ₹1,920/day avg                 │
│  📅 Days left: 12                         │
│  🎯 Need: ₹966/day to hit goal           │
│                                           │
│  💡 "You're ahead of pace! At this rate   │
│     you'll hit ₹57,600. Your Saturdays    │
│     avg ₹3,200 — try to work 2 more       │
│     Saturdays this month."                │
│                                           │
│  [Adjust Goal]  [View Breakdown]          │
└──────────────────────────────────────────┘
```

#### AI Insight Types (All From Driver's Own Data):
| Insight | Example | When |
|---------|---------|------|
| **Pace check** | "Need ₹2,800/day, doing ₹1,920" | Daily, home screen |
| **Best day** | "Saturdays avg ₹3,200" | Weekly summary |
| **Platform efficiency** | "₹22/hr on Uber vs ₹18/hr on Ola" | >7 days data |
| **Expense alert** | "Fuel up 20% — check tyre pressure?" | Anomaly detected |
| **Goal adjustment** | "₹55K realistic based on pace. Adjust?" | Mid-month if off-track |
| **Month-end review** | "Hit 92%. Top: Uber. Biggest cost: Fuel ₹5.2K" | 1st of month |
| **Streak tracking** | "🔥 7-day streak! Daily loggers earn 15% more" | Daily |

#### Guardrails (HARD RULES — Never Violated):
| Guardrail | Implementation |
|-----------|----------------|
| **Max hours cap** | If >14hrs/day logged: "Long hours detected. Optimize platform choice over more hours." |
| **Rest day awareness** | 15+ consecutive days: "Taking 1 rest day improves per-hour earnings by 12%." |
| **Realistic goal bounds** | Goal >150% of 3-month avg: "Ambitious! Best month was ₹52K. Start with ₹55K?" |
| **Never suggest unsafe behavior** | System prompt blocks: speed, safety compromise, legal violation suggestions |
| **Expense-aware goals** | Always show net alongside gross: "Gross ₹50K − Expenses ₹18K = Net ₹32K" |
| **Platform-neutral** | Insights from THEIR data only, never generic platform claims |
| **No driver-to-driver comparison** | Never "other drivers earn X" — privacy + discouragement |
| **No route/area suggestions** | Liability risk — never suggest where to drive |

#### AI System Prompt (Exact):
```
You are a financial coach for Indian gig economy drivers (Uber, Ola, Rapido, auto, taxi).

RULES (NEVER VIOLATE):
- Never suggest working more than 12 hours in a day
- Never suggest skipping rest days — recommend at least 1 day off per week
- Never recommend specific routes, areas, or surge timing
- Never compare this driver to other drivers
- Never make income guarantees or promises
- Always consider expenses when discussing earnings
- If working hours seem excessive (>70hrs/week), prioritize health advice
- Frame all suggestions as "based on your data" not general advice
- Use the driver's preferred language (from LANGUAGE field below)
- Mix local language for emotions/actions + English for numbers/technical terms
- Keep responses under 3 sentences
- Be encouraging but realistic

DRIVER DATA:
{monthly_earnings, monthly_expenses, daily_breakdown, platform_breakdown,
 hours_worked, days_worked, goal_target, days_remaining}

Generate a short, actionable insight for today.
```

#### Cost: ~₹0.025/insight (GPT-4o-mini) × 30 days = ₹0.75/month (negligible)

### 3.11 WhatsApp Daily Summary — "Aaj Ka Hisaab"

**Why WhatsApp and not just push notifications?**
- Push notifications: 15-25% open rate, easily dismissed, lost in notification tray
- WhatsApp: 90%+ open rate in India, stays in chat, feels personal, driver reads it
- WhatsApp IS the communication layer for Indian drivers (personal, fleet groups, customer contact)

#### Daily Summary (Pro — at driver's Smart Hisaab Time, Hinglish example):
```
📊 Aaj Ka Hisaab — 3 March 2026

✅ Earned: ₹2,600 (12 trips)
💸 Spent: ₹480 (fuel)
💰 Net: ₹2,120

🎯 March Goal: ₹38,400 / ₹50,000 (76.8%)
   Need ₹966/day × 12 days — you're ahead! 🔥

💡 Saturdays avg ₹3,200 for you. Plan to work this Saturday?

📸 Kal earnings snap karna mat bhoolna!
— CarVach Khata
```

#### Weekly Summary (Free — Sunday at driver's morning time, Hinglish example):
```
📊 Weekly Hisaab — 24 Feb to 2 Mar 2026

✅ Earned: ₹15,800 (72 trips)
💸 Spent: ₹4,200 (fuel ₹2,800 + food ₹1,400)
💰 Net: ₹11,600

🎯 March Goal: 31% done in Week 1. On track!
📅 Best Day: Saturday ₹3,200

💡 Pro tip: Last week fuel was 18% of earnings.
   National avg for your vehicle type: 14%.

🚀 Want daily summaries + AI insights?
   Upgrade to Pro: ₹199/mo → [link]
— CarVach Khata
```

#### If No Data Logged Today (gentle nudge, Pro only):
```
📝 Aaj ka hisaab nahi mila!

Koi baat nahi — kal log kar lena.
Agar chutti thi, ignore karo 😊

Quick log: [deep-link to app]
— CarVach Khata
```

#### Message Design Rules:
| Rule | Rationale |
|------|-----------|
| **ONE message/day max** | More = blocked/reported. Sacred limit. |
| **At driver's Smart Hisaab Time** | NOT hardcoded. Driver-chosen + AI-adaptive. See §3.11 timing design. |
| **Sunday at driver's AM time** | Weekly uses morning equivalent of driver's daily slot. |
| **Driver's language (auto-detected)** | Hinglish, Kanglish, Tanglish, Tenglish, Manglish, Banglish, English. See §3.12. |
| **Always include 1 insight** | Not just data dump — one actionable takeaway makes it valuable. |
| **Deep-link to app** | Every message has one tap-to-open link. Drives daily app opens. |
| **Opt-in required** | GDPR/TRAI compliance. Explicit consent during onboarding. |
| **Easy opt-out** | Reply "STOP" or in-app toggle. |
| **No-data days: max 2 nudges/week** | Don't nag. If they didn't log for 3+ days, skip nudge. |

#### WhatsApp Provider: Gupshup
| Factor | Gupshup | Twilio | Meta Direct |
|--------|---------|--------|-------------|
| Price/message (utility template) | ~₹0.40 | ~₹0.55 | ~₹0.35 (but complex) |
| India optimization | ✅ Best | Good | No local support |
| Template approval speed | 24-48hrs | 24-48hrs | 48-72hrs |
| Indian languages (Hindi, Kannada, Tamil, etc.) | ✅ | ✅ | ✅ |
| Fallback SMS | ✅ Built-in | ✅ | ❌ |
| **Winner** | **✅** | | |

#### Cost Model:
```
PRO daily (10 PM):
  10,000 Pro drivers × ₹0.40/msg × 30 days = ₹1.2L/month
  → Covered by 10,000 × ₹199 = ₹19.9L revenue. WhatsApp = 6% of revenue. ✅

FREE weekly (Sunday):
  100,000 Free drivers × ₹0.40/msg × 4 weeks = ₹1.6L/month
  → This is a marketing cost. Upsell line in each message drives Pro conversion.
  → If 1% convert from weekly → 1,000 × ₹199 = ₹1.99L/month. ROI positive. ✅

FLEET daily:
  5,000 fleet drivers × ₹0.40/msg × 30 days = ₹0.6L/month
  → Covered by fleet's ₹250/vehicle fee easily. ✅
```

#### Meta Template Messages (Pre-approved):
Templates must be approved by Meta before sending. Plan these:
| Template Name | Type | Content Pattern |
|--------------|------|-----------------|
| `daily_summary_v1` | Utility | Earnings + expenses + net + goal + insight |
| `weekly_summary_v1` | Utility | Week totals + goal progress + best day + Pro upsell |
| `no_data_nudge_v1` | Utility | Gentle reminder to log + deep-link |
| `doc_expiry_alert_v1` | Utility | Document name + days until expiry + renewal link |
| `goal_milestone_v1` | Utility | Goal celebration (50%, 75%, 100%) |
| `month_review_v1` | Utility | Month-end summary + next month AI suggestion |

#### Data Flow (Smart Hisaab Time Architecture):
```
Architecture: NOT a single 10 PM cron. Three-layer system:

Layer 1: Scheduled Delivery (Cron every 15 minutes)
  Every 15 min, check `driverAiContext.notificationPrefs.hisaab_time`:
    SELECT * FROM driver_ai_context
    WHERE hisaab_time_slot <= NOW()
      AND hisaab_time_slot > NOW() - INTERVAL '15 minutes'
      AND whatsapp_daily = true
      AND last_summary_date < CURRENT_DATE;
  
  For each selected driver:
    1. Fetch today's trips + expenses from DB
    2. Fetch current month goal + progress
    3. Generate 1 insight:
       - Free/Fleet: rule-based (pace, best day, expense %)
       - Pro: GPT-4o-mini with driver's AI context
    4. Detect shift type → pick title/sign-off:
       - hisaab_time 12 AM-6 AM → "Raat Ka Hisaab" + "Aaram karo 💤"
       - hisaab_time 6 AM-12 PM → "Subah Ka Hisaab" + "Din shuru!"
       - hisaab_time 12 PM-5 PM → "Hisaab" + "Baaki shift best of luck"
       - hisaab_time 5 PM-12 AM → "Aaj Ka Hisaab" + "Kal milte hain"
    5. Build template variables
    6. Send via Gupshup API
    7. Log delivery status to `whatsappMessageLog` table
    8. Update last_summary_date

Layer 2: Shift-End Triggered (Event-driven, Phase 3)
  When a trip is logged:
    - Start 45-minute inactivity timer for that driver
    - If no new trip in 45 min + current_time within ±2 hrs of usual shift end:
        → Trigger summary immediately
        → Cancel scheduled delivery for today
    - Implementation: Redis-based timer or pg_cron with per-driver scheduling

Layer 3: In-App Card (for "Jab app kholunga" drivers)
  On app open (GET /api/driver/personal/summary-card):
    - If unseen summary exists for today → show as top card
    - No WhatsApp sent. Card dismissed = marked as seen.
    - These drivers still get weekly WhatsApp (if opted in).

For no-data drivers (Pro only):
  At scheduled time, if logged 0 entries:
    If nudge_count_this_week < 2
       AND current_time NOT between 12 AM-7 AM:
      Send no_data_nudge template
    Else: skip (respect rest)

Weekly summary (Free + Pro, Sunday):
  Cron Sunday at driver's preferred morning time
  (hisaab_time mapped to morning: e.g., night driver who chose
   1:30 AM daily → gets weekly at 10 AM Sunday, not 1:30 AM Sunday)
```

#### New Table: `whatsappMessageLog`
```typescript
export const whatsappMessageLog = pgTable("whatsapp_message_log", {
  id:           varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:     varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),
  templateName: text("template_name").notNull(),       // 'daily_summary_v1', 'weekly_summary_v1', etc.
  phone:        text("phone").notNull(),
  status:       text("status").default("sent"),         // 'sent', 'delivered', 'read', 'failed'
  triggerType:  text("trigger_type").default("scheduled"), // 'scheduled', 'shift_end', 'in_app'
  gupshupMsgId: text("gupshup_msg_id"),                // For delivery tracking callback
  variables:    jsonb("variables"),                      // Template variable values sent
  failReason:   text("fail_reason"),                    // If status = 'failed'
  scheduledFor: timestamp("scheduled_for"),             // When message was supposed to be sent
  sentAt:       timestamp("sent_at").defaultNow(),
  deliveredAt:  timestamp("delivered_at"),
  readAt:       timestamp("read_at"),
});
```

#### `notificationPrefs` Schema (in `driverAiContext`):
```json
{
  "hisaab_time": "22:00",          // Driver's chosen time (24h format, IST)
  "hisaab_slot": "raat",            // subah|dopahar|shaam|raat|late_night|in_app
  "hisaab_source": "driver_chosen", // driver_chosen|ai_suggested|shift_detected
  "shift_detected_end": null,       // AI-detected shift end time (after 14 days)
  "allow_late_night_msgs": true,    // Explicit consent for 12AM-6AM delivery
  "weekly_morning_time": "10:00",   // Sunday weekly summary time (always morning)
  "whatsapp_daily": true,           // Pro only
  "whatsapp_weekly": true,          // Free + Pro
  "whatsapp_doc_expiry": true,      // All tiers
  "whatsapp_goal_milestones": true, // Pro only
  "push_daily_reminder": true,
  "push_weekly_summary": true,
  "detected_rest_day": null,        // AI-detected weekly off (e.g., "tuesday")
  "opted_in_at": "2026-03-01T10:00:00Z",
  "opted_out_at": null
}
```

#### Pricing Tiers (Driver Interview Validated: ₹199/month)

**TIER 1: FREE (Khata Basic) — "Apna hisaab rakho"**
| Feature | Included |
|---------|----------|
| Manual earnings/expense logging | ✅ Unlimited |
| Basic dashboard (today + this month) | ✅ |
| 1 vehicle profile | ✅ |
| Document upload (5 docs) + expiry alerts | ✅ |
| Vehicle condition proof | 1/week |
| Goal setting + progress bar (pure math) | ✅ |
| Daily pace nudge (rule-based, no AI) | ✅ |
| AI month-end review | 1 free/month |
| Screenshot earnings extraction | 5/month |
| AI receipt scanner | ❌ |
| AI daily insight | ❌ |
| AI goal suggestion | ❌ |
| AI expense anomaly alerts | ❌ |
| Advanced analytics (platform compare) | ❌ |
| Monthly P&L export (PDF/CSV) | ❌ |
| Life goals with AI milestones | ❌ |
| Unlimited vehicles | ❌ (1 only) |
| WhatsApp summary | Weekly only (Sunday) |

**TIER 2: PRO ₹199/month or ₹1,499/year (save 37%) — "Full control. Full protection."**
| Feature | Included |
|---------|----------|
| Everything in Free | ✅ |
| AI screenshot extraction | Unlimited (200/month pool) |
| AI receipt scanner | 200/month (shared pool with screenshots) |
| Unlimited vehicle condition proofs | ✅ |
| Side-by-side photo compare + PDF reports | ✅ |
| AI Goal Coach (daily insights, GPT-4o-mini) | ✅ |
| AI expense anomaly alerts | ✅ |
| Advanced analytics (platform comparison, per-km, best day) | ✅ |
| Life goals with AI milestones | ✅ |
| Monthly P&L export (PDF/CSV) | ✅ |
| Unlimited vehicles + documents | ✅ |
| Accident documentation with PDF report | ✅ |
| WhatsApp daily summary + AI insight | ✅ (at driver's Smart Hisaab Time) |
| No ads | ✅ |

**TIER 3: FLEET ₹250/vehicle/month (for fleet owners like Zeroleap)**
| Feature | Included |
|---------|----------|
| All Pro features for fleet drivers (included!) | ✅ |
| Fleet dashboard, assignments, geofencing, attendance | ✅ |
| Organization management, team roles (owner/admin/viewer) | ✅ |
| Driver onboarding with face verification | ✅ |
| Vehicle tracking + charging management | ✅ |
| Analytics, reports, billing | ✅ |
| Multi-admin team management | ✅ |
| GST invoicing | ✅ |

**Fleet-Pro-Included Mechanic (KEY GROWTH LEVER):**
```
Driver joins fleet → Auto-gets Pro features (fleet pays ₹250/vehicle)
  → Driver uses AI screenshots, vehicle proofs, goals → gets hooked on Pro
  → Driver leaves fleet → Pro downgrades to Free
  → Driver: "Mujhe woh AI wala feature chahiye" → pays ₹199/month personally
  → CONVERSION RATE: Much higher because driver already experienced Pro

Fleet owners = your Pro sampling channel.
Every fleet driver who leaves = potential ₹199 subscriber.
```

**Revenue Projections:**
```
MONTH 6:
  Free drivers: 50,000
  Pro drivers (direct): 2,000 × ₹199 = ₹3.98L/month
  Fleet vehicles: 200 × ₹250 = ₹0.50L/month
  Ex-fleet Pro converts: 300 × ₹199 = ₹0.60L/month
  Total: ₹5.08L/month

MONTH 12:
  Free drivers: 200,000
  Pro drivers (direct): 12,000 × ₹199 = ₹23.88L/month
  Fleet vehicles: 1,000 × ₹250 = ₹2.50L/month
  Ex-fleet Pro converts: 2,000 × ₹199 = ₹3.98L/month
  Total: ₹30.36L/month (~₹3.6Cr ARR)

MONTH 24:
  Free drivers: 500,000
  Pro drivers: 40,000 × ₹199 = ₹79.6L/month
  Fleet vehicles: 5,000 × ₹250 = ₹12.5L/month
  Total: ₹92.1L/month (~₹11Cr ARR)
```

**₹199 Justification (from driver interviews):**
- ₹199/month = ₹6.6/day = 0.33% of ₹2,000/day earnings
- ONE saved false damage claim (₹5K-50K) = 25-250x monthly ROI
- Vehicle condition proof alone justifies the price
- Drivers who earn ₹40K+/month evaluate it seriously at this price point

---

### 3.12 Multi-Language — "Apni Bhaasha Mein" (In Your Own Language)

#### Why This Is Non-Negotiable

India has **22 scheduled languages** and **19,500+ mother tongues**. A Kannada auto driver
in Bangalore doesn't think in Hindi. A Tamil cab driver in Chennai will ignore Hinglish
messages. A Telugu trucker from Hyderabad wants his hisaab in Telugu.

**The reality of how Indian drivers use language:**
- They DON'T speak pure any language — they mix with English
- A Bangalore driver speaks "Kanglish" (Kannada + English): "Fuel ₹500 haakide, total trip 8"
- A Chennai driver speaks "Tanglish" (Tamil + English): "Fuel ₹500 potten, total trip 8"
- A Mumbai driver speaks "Manglish" (Marathi + English): "Fuel ₹500 takla, total trip 8"
- A Kolkata driver speaks "Banglish" (Bengali + English): "Fuel ₹500 diyechi, total trip 8"
- Numbers (₹, counts) are ALWAYS in English/numerals — never local script numbers

**If we only support Hinglish:**
- Works in: Delhi NCR, UP, Rajasthan, Bihar, MP, Jharkhand (~40% of India)
- FAILS in: Karnataka, Tamil Nadu, Kerala, AP/Telangana, Maharashtra, West Bengal, Gujarat, Odisha (~60% of India)
- South India alone = 25%+ of India's ride-hailing/delivery market

#### Language Priority: Top 8 (covers 92% of Indian drivers)

| # | Language | Mix Name | Markets | Driver Pop. | Phase |
|---|----------|----------|---------|-------------|-------|
| 1 | Hindi + English | **Hinglish** | Delhi NCR, UP, MP, Bihar, Rajasthan, Jharkhand | ~35% | MVP |
| 2 | Kannada + English | **Kanglish** | Bangalore, Karnataka | ~8% | MVP |
| 3 | Tamil + English | **Tanglish** | Chennai, Coimbatore, Tamil Nadu | ~9% | MVP |
| 4 | Telugu + English | **Tenglish** | Hyderabad, Vizag, AP, Telangana | ~8% | Phase 2 |
| 5 | Marathi + English | **Manglish** | Mumbai, Pune, Maharashtra | ~10% | Phase 2 |
| 6 | Bengali + English | **Banglish** | Kolkata, Bengal | ~7% | Phase 2 |
| 7 | Malayalam + English | **Malglish** | Kochi, Trivandrum, Kerala | ~4% | Phase 3 |
| 8 | Gujarati + English | **Gujlish** | Ahmedabad, Surat, Gujarat | ~5% | Phase 3 |
| — | Pure English | **English** | Multi-city fleet owners, NRI drivers | ~6% | MVP |

**MVP ships with: Hinglish, Kanglish, Tanglish, English** (covers ~58% of drivers)

#### How Language Affects Every Layer

| Layer | What Changes | Example (Kannada) |
|-------|-------------|-------------------|
| **Onboarding** | All screens in driver's language | "Nimma bhaasha choose maadi" |
| **WhatsApp templates** | Separate Meta-approved template per language | "📊 Ivattu Lekka — 4 March 2026" |
| **AI insights** | GPT generates in driver's language | "Saturday nimge ₹3,200 avg. Ee Saturday drive maadthira?" |
| **Push notifications** | Title + body in language | "Ivattu ₹2,600 earn maadidiri! 🔥" |
| **In-app UI strings** | Buttons, labels, tab names | "Khata" → "Lekka" (Kannada), "Kanakku" (Tamil) |
| **Error messages** | Friendly errors in language | "Network illa, matte try maadi" |
| **Goal names** | Life goals localized | "Mane (Home)" in Kannada, "Veedu" in Tamil |
| **WhatsApp sign-offs** | Time-of-day greetings | "Vishrama thegedkoli 💤" (Kannada for "Aaram karo") |

#### Language Detection: 3-Layer Auto-Detect + Manual Override

```
Layer 1: Phone Locale (most reliable)
  navigator.language or Capacitor device.getLanguageCode()
  "kn-IN" → Kannada, "ta-IN" → Tamil, "hi-IN" → Hindi
  
Layer 2: SIM/Phone Number (fallback)
  Phone starts with certain patterns (unreliable, don't use alone)
  
Layer 3: Registration City (strong signal)
  City = "Bangalore" → suggest Kanglish
  City = "Chennai" → suggest Tanglish
  City = "Mumbai" → suggest Manglish
  City = "Delhi" → suggest Hinglish

Final: Explicit Choice (always available, always overrides)
  First app open → "Apni bhaasha choose karo" with script names:
  
  [ हिंदी  Hindi ]
  [ ಕನ್ನಡ  Kannada ]
  [ தமிழ்  Tamil ]
  [ English ]
  
  Each shown in its OWN script so even non-English readers can pick.
  Change anytime in Settings > Language.
```

#### WhatsApp Template Strategy Per Language

Each language needs **separate Meta-approved templates** (Meta requires this).
Templates are NOT translated word-for-word — they're written by native speakers
in the natural "mix" style of that region.

**Daily Summary — Hinglish:**
```
📊 Aaj Ka Hisaab — {date}

✅ Earned: ₹{earned} ({trips} trips)
💸 Spent: ₹{spent} ({category})
💰 Net: ₹{net}

🎯 {month} Goal: ₹{progress} / ₹{target} ({percent}%)
💡 {insight}

📸 {cta}
— CarVach Khata
```

**Daily Summary — Kanglish (Kannada + English):**
```
📊 Ivattu Lekka — {date}

✅ Earn: ₹{earned} ({trips} trips)
💸 Karch: ₹{spent} ({category})
💰 Net: ₹{net}

🎯 {month} Goal: ₹{progress} / ₹{target} ({percent}%)
💡 {insight}

📸 {cta}
— CarVach Khata
```

**Daily Summary — Tanglish (Tamil + English):**
```
📊 Innaiku Kanakku — {date}

✅ Earn: ₹{earned} ({trips} trips)
💸 Selavu: ₹{spent} ({category})
💰 Net: ₹{net}

🎯 {month} Goal: ₹{progress} / ₹{target} ({percent}%)
💡 {insight}

📸 {cta}
— CarVach Khata
```

**Daily Summary — Tenglish (Telugu + English):**
```
📊 Ee Roju Lekka — {date}

✅ Earn: ₹{earned} ({trips} trips)
💸 Kharchu: ₹{spent} ({category})
💰 Net: ₹{net}

🎯 {month} Goal: ₹{progress} / ₹{target} ({percent}%)
💡 {insight}

📸 {cta}
— CarVach Khata
```

**Daily Summary — Manglish (Marathi + English):**
```
📊 Aajcha Hisaab — {date}

✅ Kamai: ₹{earned} ({trips} trips)
💸 Kharcha: ₹{spent} ({category})
💰 Net: ₹{net}

🎯 {month} Goal: ₹{progress} / ₹{target} ({percent}%)
💡 {insight}

📸 {cta}
— CarVach Khata
```

#### Key Localization Terms (Cheat Sheet)

| Concept | Hinglish | Kanglish | Tanglish | Tenglish | Manglish | Banglish |
|---------|----------|----------|----------|----------|----------|----------|
| Today's Summary | Aaj Ka Hisaab | Ivattu Lekka | Innaiku Kanakku | Ee Roju Lekka | Aajcha Hisaab | Aajker Hishab |
| Weekly Summary | Weekly Hisaab | Varada Lekka | Vaara Kanakku | Vaaram Lekka | Aathavdyacha Hisaab | Saptaher Hishab |
| Night Summary | Raat Ka Hisaab | Raathri Lekka | Iravu Kanakku | Raatri Lekka | Raatricha Hisaab | Raater Hishab |
| Earned | Kamaya | Earn maadidru | Earn panninga | Earn chesaru | Kamai keli | Earn korecho |
| Spent | Kharcha | Karch aaytu | Selavu aachhu | Kharchu ayyindi | Kharcha jhala | Khoroch hoyeche |
| Goal | Lakshya | Goal/Target | Goal/Ilaakku | Goal/Lakshyam | Udhishta | Lokkho |
| Rest | Aaram karo | Vishrama thegedkoli | Aaraam edungal | Aaraam cheyandi | Vishraanti ghya | Aaraam koro |
| My Dream | Mera Sapna | Nanna Kanasu | En Kanavu | Naa Kala | Mazha Swapna | Amar Shopno |
| My Vehicle | Meri Gaadi | Nanna Vehicle | En Vandi | Naa Bandi | Mazhi Gaadi | Amar Gaadi |

#### AI Insight Generation Per Language

GPT-4o-mini supports all Indian languages natively. System prompt adjustment:

```
System prompt addition for language:

LANGUAGE: {driver.preferredLanguage}
Generate the insight in {language_name} mixed with English.
Style: Casual, like a friend talking. Mix local language for emotions/actions
and English for numbers/technical terms.
Examples for {language_name}:
- Kannada: "Saturday nimge best day. ₹3,200 avg idhe. Ee Saturday plan maadi?"
- Tamil: "Saturday ungalukku best day. ₹3,200 avg irukku. Ee Saturday plan pannunga?"
- Telugu: "Saturday meeku best day. ₹3,200 avg undhi. Ee Saturday plan cheyandi?"
```

#### Implementation Architecture: i18n Framework

```
client/
  src/
    i18n/
      index.ts              ← i18next setup, language detection
      locales/
        hi.json             ← Hinglish strings (default)
        kn.json             ← Kanglish strings
        ta.json             ← Tanglish strings
        te.json             ← Tenglish strings
        mr.json             ← Manglish strings
        bn.json             ← Banglish strings
        en.json             ← Pure English
      
server/
  i18n/
    whatsapp-templates/
      daily_summary/
        hi.ts               ← Hinglish template builder
        kn.ts               ← Kannada template builder
        ta.ts               ← Tamil template builder
        ...
      weekly_summary/
        hi.ts
        kn.ts
        ...
    ai-prompts/
      insight_prompt.ts     ← Language-aware prompt builder
      goal_prompt.ts
```

**Library: `i18next` + `react-i18next`** (industry standard, lightweight)
- JSON key-based: `t('dashboard.earned')` → "Earned" / "Earn maadidru" / "Earn panninga"
- Pluralization rules per language (e.g., Hindi has different plural rules)
- Numbers always formatted with Indian numbering: ₹1,00,000 (not ₹100,000)
- Dates: "4 March 2026" (English month names universally understood)

#### WhatsApp Template Registration Strategy

Meta requires:
1. Each language variant = separate template
2. Template name convention: `{type}_{lang}_{version}`
   - `daily_summary_hi_v1`, `daily_summary_kn_v1`, `daily_summary_ta_v1`
3. All templates submitted together for faster approval

| Template | Languages | Total Templates |
|----------|-----------|-----------------|
| Daily Summary | hi, kn, ta, en (MVP) | 4 |
| Weekly Summary | hi, kn, ta, en | 4 |
| No-Data Nudge | hi, kn, ta, en | 4 |
| Doc Expiry Alert | hi, kn, ta, en | 4 |
| Goal Milestone | hi, kn, ta, en | 4 |
| Month Review | hi, kn, ta, en | 4 |
| **Total MVP** | | **24 templates** |
| Phase 2 (+te, mr, bn) | +3 langs × 6 types | +18 templates |
| Phase 3 (+ml, gu) | +2 langs × 6 types | +12 templates |

#### Language in `driverAiContext` Schema Update

```typescript
preferredLanguage: text("preferred_language").default("hi"),
  // 'hi' = Hinglish (default)
  // 'kn' = Kanglish
  // 'ta' = Tanglish
  // 'te' = Tenglish
  // 'mr' = Manglish
  // 'bn' = Banglish
  // 'ml' = Malglish
  // 'gu' = Gujlish
  // 'en' = Pure English

languageDetectedFrom: text("language_detected_from"),
  // 'phone_locale' | 'registration_city' | 'manual_choice'
  // Tracks HOW we determined language (for analytics + fallback)
```

#### Onboarding Flow: Language → Hisaab Time (Single Screen Combo)

Combine language + hisaab time in onboarding to reduce steps:
```
Screen 1 (after OTP verification):

  🌐 Bhaasha / Language / ಭಾಷೆ / மொழி

  [ हिंदी  Hindi ]      ← Each button shows in ITS OWN script
  [ ಕನ್ನಡ  Kannada ]      so pre-literate users can recognize
  [ தமிழ்  Tamil ]
  [ English ]

  (Auto-detected: {detected_language} — tap to change)

Screen 2 (immediately after, in chosen language):

  🕐 Hisaab kab bheje? (Hinglish)
  🕐 Lekka yavaga kalsu? (Kannada)
  🕐 Kanakku eppo anuppanum? (Tamil)

  [ ☀️  Subah 6-10 AM ]   ← Slot names in chosen language
  [ 🌤️ Dopahar 12-4 PM ]
  [ 🌅 Shaam 6-8 PM ]
  [ 🌙 Raat 9-11 PM ]
  [ 🌃 Late Night 12-3 AM ]
  [ 📱 App open aaga thorsthini ] ← Kannada for "show when I open app"

  Ya exact time: [ __ : __ ]
```

#### Cost Impact of Multi-Language

| Item | Additional Cost | Notes |
|------|----------------|-------|
| WhatsApp templates | ₹0 extra | Same ₹0.40/msg regardless of language |
| AI insights (GPT-4o-mini) | ₹0 extra | Same token cost for all languages |
| Translation (initial) | ₹5K-10K | Native speakers review templates + UI strings |
| i18next library | ₹0 | Open source, ~3KB gzipped |
| Meta template approval | 1-3 days more | More templates to approve, but simultaneous submission |
| Ongoing maintenance | ~2 hrs/feature | Each new UI string needs n-language entries |

**Total: ~₹10K one-time + negligible ongoing. Not doing this = losing 60% of India.**

---

## 4. Part C — Implementation Phases

### Phase 1: Security Hardening (Week 1) — BLOCKERS CLEARED
All P0 + P1 fixes. No new features until these are done.

| Day | Tasks | Output |
|-----|-------|--------|
| **Day 1** | A1 (CORS), A2 (token refresh), A3 (assignment crash), A13 (cookie secure flag) | 4 critical bugs fixed |
| **Day 2** | A4 (org ownership on PUT/DELETE) — the big one | 22+ endpoints secured |
| **Day 3** | A5 (rate limit), A6 (driver org header), A7 (analytics scoping) | API hardened |
| **Day 4** | A8 (leave requests scope), A9 (legacy attendance), A10 (webhook raw body), A12 (idempotency) | Data isolation complete |
| **Day 5** | Testing all fixes end-to-end. Deploy to staging. | Staging verified |

### Phase 2: Driver Standalone MVP + AI Core (Week 2-4)

| Day | Tasks | Output |
|-----|-------|--------|
| **Day 1** | Schema: add `platform` + `tripCount` + `incentives` + `commissionPercent` + `netEarnings` + `onlineHours` to `driverPersonalTrips`, create `driverVehicles` table, create `ridePlatforms` reference table | DB ready |
| **Day 2** | Schema: create `recurringExpenses` table, `driverGoals` (with life goals), `vehicleInspections`, `vehicleInspectionPhotos`, `driverAiContext` (with `preferredLanguage`, `languageDetectedFrom`). Modify `driverDocuments` (+expiryDate), `driverExpenses` (+vehicleId, +recurringId) | DB ready |
| **Day 3** | **i18n setup**: Install `i18next` + `react-i18next`. Create locale files (hi, kn, ta, en). Language picker component. Auto-detect from device locale + registration city. Backend: language-aware AI prompt builder | i18n ready |
| **Day 4** | Backend: Enhance `/api/personal/trips` POST to accept platform + tripCount + incentives. New: `/api/personal/vehicles` CRUD. New: `/api/personal/platforms` (list available platforms) | API ready |
| **Day 4** | Backend: `/api/personal/recurring-expenses` CRUD. Enhance `/api/personal/dashboard` with platform breakdown, daily trend, expense categories, today/month/comparison/alerts | API ready |
| **Day 5** | Backend: AI screenshot extraction endpoint `POST /api/personal/trips/ai-extract` (GPT-4o vision → auto-fill form). AI receipt scanner `POST /api/personal/expenses/ai-extract`. Token deduction from `driver_subscriptions` | AI core ready |
| **Day 6** | Backend: `/api/personal/goals` CRUD (monthly + life goals) + AI insight endpoint `POST /api/personal/goals/ai-insight` (GPT-4o-mini with guardrail system prompt). Rule-based pace/nudge calculator (free tier). `/api/personal/stats` advanced analytics | Goals + Stats ready |
| **Day 7** | Backend: Vehicle inspection routes — `POST /api/personal/inspections` (start), photo upload, complete, accident quick-start. PDF report generation (inspection photos + metadata → R2). AI context service: auto-update context on every data entry | Inspection + AI context ready |
| **Day 8** | Backend: Inspection compare endpoint (side-by-side pre/post), share via WhatsApp/email. AI context endpoints (read, preferences, feedback, dismiss). Life goal contribution + timeline endpoints | Full API done |
| **Day 9-10** | Frontend: New standalone driver home screen ("Digital Khata"). Primary CTA: "📸 Snap Earnings" + AI auto-fill. Secondary: manual entry. Goal progress bar + AI insight card on home | UI shell |
| **Day 11-12** | Frontend: Stats tab (Recharts — platform pie, daily trend, expense breakdown), Vehicle tab (CRUD + EMI tracker + condition proof camera), Documents tab with expiry badges | UI core |
| **Day 13** | Frontend: Goals tab "Mera Sapna" — monthly goals + life goals with emoji + progress rings. Inspection camera (4-angle guided capture + damage annotation). Side-by-side compare view | Goals + Inspection UI |
| **Day 14** | Frontend: Routing fix — standalone drivers → `/my-dashboard`, fleet drivers get bottom nav toggle. Goal Coach card with AI insights (Pro badge). More tab with profile, fleets, export, tax, subscription, referral | Routing + More |
| **Day 15** | Integration testing: screenshot flow, goal tracking, vehicle inspection end-to-end, AI context building, free vs pro gating, token deduction. Deploy to staging | MVP deployed |

### Phase 3: Growth & Engagement (Week 5-6)

| Task | Output |
|------|--------|
| Push notifications: daily "Log your earnings" reminder (8 PM if not logged), weekly P&L summary | Engagement loop |
| **WhatsApp Daily Summary (Pro)**: Gupshup integration, Smart Hisaab Time dispatch cron (every 15 min), multi-language templates (hi/kn/ta/en), earnings+goal+insight | **#1 retention feature** |
| **WhatsApp Weekly Summary (Free)**: Sunday at driver's morning time, week's P&L + goal progress + best day, multi-language | Free tier engagement |
| Month-end AI review: auto-generated report + next month goal suggestion (WhatsApp + in-app) | Retention |
| Export PDF/CSV of monthly P&L (with platform breakdown) | Utility feature |
| Referral system: driver shares → friend signs up → both get 1 week Pro trial | Growth loop |
| Document expiry cron: 30/15/7 day push + in-app alerts + WhatsApp alert for critical (7-day) | Safety/compliance |

### Phase 4: Technical Debt (Ongoing, Week 5+)

| Task | Output |
|------|--------|
| A14: Split routes.ts monolith | Maintainable codebase |
| A15: Database indexes | Query performance |
| A16: Zod input validation | Input security |
| A17: Test suite (critical paths) | Regression safety |
| A18: Audit trail | Compliance |
| A19: Soft deletes | Data safety |
| A20: Token revocation | Session security |

---

## 5. Part D — Data Model Changes

### 5.1 Modify: `driverPersonalTrips`

Add these columns (do NOT remove existing columns):

```typescript
// NEW columns to add
platform:         text('platform'),           // 'uber', 'ola', 'rapido', 'namma_yatri', 'indrive', 'own', 'other'
platformLabel:    text('platform_label'),      // Custom name if platform = 'other'
tripCount:        integer('trip_count'),        // Number of trips that day (vs current single-trip model)
incentives:       numeric('incentives', { precision: 10, scale: 2 }),  // Platform incentives/bonuses
commissionPercent: numeric('commission_percent', { precision: 5, scale: 2 }), // Platform commission %
commissionAmount: numeric('commission_amount', { precision: 10, scale: 2 }), // Calculated commission
netEarnings:      numeric('net_earnings', { precision: 10, scale: 2 }),      // earnings - commission + incentives
onlineHours:      numeric('online_hours', { precision: 5, scale: 2 }),       // Hours online on platform
```

**Migration note:** Existing trips with no `platform` default to `'own'` (private/direct customer).
Existing `earnings` column stays as-is (gross earnings). `netEarnings` = computed field.

### 5.2 New Table: `driverVehicles`

```typescript
export const driverVehicles = pgTable("driver_vehicles", {
  id:               varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:         varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),
  nickname:         text("nickname"),                    // "My Swift", "Auto"
  make:             text("make"),                        // Maruti, Tata, Bajaj
  model:            text("model"),                       // Swift Dzire, Nexon EV, RE Auto
  year:             integer("year"),
  fuelType:         text("fuel_type"),                   // petrol, diesel, cng, ev, hybrid
  registrationNo:   text("registration_no"),
  vehicleType:      text("vehicle_type"),                // car, auto, bike, ev_car, ev_bike
  ownership:        text("ownership"),                   // owned, financed, rented, leased
  
  // EMI Tracking
  emiAmount:        numeric("emi_amount",  { precision: 10, scale: 2 }),
  emiStartDate:     timestamp("emi_start_date"),
  emiEndDate:       timestamp("emi_end_date"),
  totalLoanAmount:  numeric("total_loan_amount", { precision: 12, scale: 2 }),
  
  // Insurance
  insuranceProvider: text("insurance_provider"),
  insuranceExpiry:  timestamp("insurance_expiry"),
  insurancePremium: numeric("insurance_premium", { precision: 10, scale: 2 }),
  
  // Tracking
  currentOdometer:  numeric("current_odometer", { precision: 10, scale: 1 }),
  photoUrl:         text("photo_url"),
  
  isPrimary:        boolean("is_primary").default(true),
  isActive:         boolean("is_active").default(true),
  createdAt:        timestamp("created_at").defaultNow(),
  updatedAt:        timestamp("updated_at").defaultNow(),
});
```

### 5.3 New Table: `recurringExpenses`

```typescript
export const recurringExpenses = pgTable("recurring_expenses", {
  id:          varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:    varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),
  category:    text("category").notNull(),         // emi, insurance, phone, rent, other
  label:       text("label").notNull(),            // "Car EMI", "Insurance Premium", "Phone Bill"
  amount:      numeric("amount", { precision: 10, scale: 2 }).notNull(),
  frequency:   text("frequency").notNull(),        // monthly, quarterly, yearly
  dayOfMonth:  integer("day_of_month"),            // 1-31, when it's due
  startDate:   timestamp("start_date").notNull(),
  endDate:     timestamp("end_date"),              // null = ongoing
  isActive:    boolean("is_active").default(true),
  createdAt:   timestamp("created_at").defaultNow(),
});
```

**Cron job:** Daily, auto-create entries in `driverExpenses` for any recurring expense due today.

### 5.4 New Table: `ridePlatforms` (Reference Data)

```typescript
export const ridePlatforms = pgTable("ride_platforms", {
  id:                varchar("id").primaryKey(),        // 'uber', 'ola', 'rapido', etc.
  name:              text("name").notNull(),             // 'Uber', 'Ola', 'Rapido'
  logoUrl:           text("logo_url"),
  defaultCommission: numeric("default_commission", { precision: 5, scale: 2 }), // 25.00 = 25%
  commissionType:    text("commission_type"),            // 'percentage', 'fixed', 'subscription'
  isActive:          boolean("is_active").default(true),
  sortOrder:         integer("sort_order").default(0),
});
```

Seed data:
```sql
INSERT INTO ride_platforms (id, name, default_commission, commission_type, sort_order) VALUES
  ('uber',        'Uber',         25.00, 'percentage',   1),
  ('ola',         'Ola',          25.00, 'percentage',   2),
  ('rapido',      'Rapido',       15.00, 'percentage',   3),
  ('namma_yatri', 'Namma Yatri',  0.00, 'subscription', 4),
  ('indrive',     'InDrive',      10.00, 'percentage',   5),
  ('blusmart',    'BluSmart',      0.00, 'fixed',        6),
  ('own',         'Private/Own',   0.00, 'percentage',   7),
  ('other',       'Other',         0.00, 'percentage',   99);
```

### 5.5 New Table: `driverGoals`

```typescript
export const driverGoals = pgTable("driver_goals", {
  id:          varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:    varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),
  type:        text("type").notNull(),              // 'monthly_earnings', 'monthly_trips', 'monthly_savings'
  targetValue: numeric("target_value", { precision: 12, scale: 2 }).notNull(),
  month:       integer("month").notNull(),          // 1-12
  year:        integer("year").notNull(),
  createdAt:   timestamp("created_at").defaultNow(),
});
```

### 5.6 Modify: `driverDocuments`

Add:
```typescript
expiryDate:     timestamp("expiry_date"),           // For DL, insurance, permit, RC
reminderSent:   boolean("reminder_sent").default(false), // Track if 30-day reminder sent
```

### 5.7 Modify: `driverExpenses`

Add:
```typescript
vehicleId:      varchar("vehicle_id").references(() => driverVehicles.id), // Link expense to specific vehicle
recurringId:    varchar("recurring_id").references(() => recurringExpenses.id), // If auto-created from recurring
```

### 5.8 New Table: `vehicleInspections`

The core record for each vehicle condition capture (pre-trip, post-trip, accident, standalone).

```typescript
export const vehicleInspections = pgTable("vehicle_inspections", {
  id:              varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:        varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),
  vehicleId:       varchar("vehicle_id").references(() => driverVehicles.id),  // null = fleet vehicle not in driverVehicles
  fleetVehicleId:  varchar("fleet_vehicle_id"),      // If inspecting a fleet-assigned vehicle (references vehicles.id)
  organizationId:  varchar("organization_id"),       // null for standalone driver inspections

  type:            text("type").notNull(),           // 'pre_trip', 'post_trip', 'accident', 'standalone', 'periodic'
  status:          text("status").default("completed"), // 'in_progress', 'completed'

  // Location + Time (tamper-proof evidence)
  latitude:        numeric("latitude", { precision: 10, scale: 7 }),
  longitude:       numeric("longitude", { precision: 10, scale: 7 }),
  address:         text("address"),                  // Reverse-geocoded address
  inspectedAt:     timestamp("inspected_at").notNull().defaultNow(),

  // Face Verification (proves the driver did this inspection)
  selfieUrl:       text("selfie_url"),               // Optional: selfie at time of inspection
  faceVerified:    boolean("face_verified").default(false),

  // Odometer
  odometerReading: numeric("odometer_reading", { precision: 10, scale: 1 }),

  // Damage Summary
  hasDamage:       boolean("has_damage").default(false),
  damageNotes:     text("damage_notes"),             // Free text: "Scratch on rear bumper, dent on left door"
  damageSeverity:  text("damage_severity"),          // 'none', 'minor', 'moderate', 'major'

  // For accident type
  accidentDetails:  text("accident_details"),        // What happened
  weatherCondition: text("weather_condition"),       // 'clear', 'rain', 'fog', 'night' (auto or manual)
  otherPartyInfo:   text("other_party_info"),        // Other vehicle number, driver details
  policeReportFiled: boolean("police_report_filed").default(false),
  insuranceClaimId: text("insurance_claim_id"),

  // Metadata
  photoCount:      integer("photo_count").default(0),
  pdfReportUrl:    text("pdf_report_url"),           // Generated PDF report URL (Cloudflare R2)
  sharedWith:      jsonb("shared_with"),             // Array of phone numbers / emails this was shared with

  createdAt:       timestamp("created_at").defaultNow(),
  updatedAt:       timestamp("updated_at").defaultNow(),
});
```

### 5.9 New Table: `vehicleInspectionPhotos`

Individual photos within an inspection. Supports 4-angle standard photos + unlimited close-ups.

```typescript
export const vehicleInspectionPhotos = pgTable("vehicle_inspection_photos", {
  id:             varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  inspectionId:   varchar("inspection_id").references(() => vehicleInspections.id, { onDelete: "cascade" }).notNull(),

  angle:          text("angle").notNull(),           // 'front', 'rear', 'left', 'right', 'closeup', 'interior', 'dashboard', 'surroundings'
  photoUrl:       text("photo_url").notNull(),       // Cloudflare R2 URL
  thumbnailUrl:   text("thumbnail_url"),             // Compressed thumbnail for list views

  // Damage annotation (driver taps on photo to circle damage)
  annotations:    jsonb("annotations"),              // Array of { x, y, radius, label } circles drawn on image
  hasDamage:      boolean("has_damage").default(false),
  damageNote:     text("damage_note"),               // "Scratch near headlight"

  // Metadata (auto-captured from image EXIF or device)
  latitude:       numeric("latitude", { precision: 10, scale: 7 }),
  longitude:      numeric("longitude", { precision: 10, scale: 7 }),
  capturedAt:     timestamp("captured_at").notNull().defaultNow(),

  sortOrder:      integer("sort_order").default(0),  // Display order within inspection
  createdAt:      timestamp("created_at").defaultNow(),
});
```

### 5.10 New Table: `driverAiContext`

Persistent AI memory per driver. Enables personalized insights across sessions.
Updated by the system after each AI interaction and each data entry. **Not driver-editable.**

```typescript
export const driverAiContext = pgTable("driver_ai_context", {
  id:              varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:        varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull().unique(),

  // Financial Profile (auto-built from data)
  financialProfile: jsonb("financial_profile"),
  // {
  //   avgMonthlyEarnings: 42000,         // Rolling 3-month avg
  //   avgMonthlyExpenses: 18000,
  //   avgNetProfit: 24000,
  //   primaryPlatform: "uber",            // Highest earnings
  //   platformMix: { uber: 60, ola: 30, rapido: 10 },
  //   incomeStability: "stable",          // 'stable', 'volatile', 'growing', 'declining'
  //   expenseCategories: { fuel: 45, emi: 30, maintenance: 10, food: 8, other: 7 },
  //   bestDay: "saturday",
  //   bestTimeSlot: "morning",            // If hours data available
  //   savingsRate: 57,                    // % of earnings saved
  // }

  // Work Pattern (auto-detected)
  workPattern: jsonb("work_pattern"),
  // {
  //   avgDaysPerWeek: 6.2,
  //   avgHoursPerDay: 10.5,
  //   longestStreak: 23,                  // Consecutive days worked
  //   restDayFrequency: 0.8,             // Rest days per week avg
  //   overworkFlag: false,                // >70hrs/week detected
  //   seasonalTrend: "steady",           // 'steady', 'weekend_heavy', 'seasonal'
  //   peakEarningDays: ["saturday", "friday"],
  // }

  // Vehicle Context
  vehicleContext: jsonb("vehicle_context"),
  // {
  //   vehicleType: "cng_sedan",
  //   ownership: "financed",
  //   monthlyEmi: 15000,
  //   emiMonthsRemaining: 14,
  //   fuelCostPerKm: 3.2,
  //   avgMonthlyFuel: 5500,
  //   maintenanceFrequency: "monthly",
  //   totalCostOfOwnership: 850,          // Per day
  //   vehicleAge: 2.5,                    // Years
  // }

  // Life Context (from goals + profile)
  lifeContext: jsonb("life_context"),
  // {
  //   city: "Bangalore",
  //   familySize: 4,
  //   dependents: 2,
  //   activeLifeGoals: [
  //     { name: "Daughter's school", target: 300000, current: 120000, deadline: "2027-12" },
  //     { name: "Emergency fund", target: 50000, current: 32000 }
  //   ],
  //   hasHealthInsurance: false,
  //   hasVehicleInsurance: true,
  //   debtTotal: 280000,                  // Total outstanding debt
  //   debtMonthlyPayment: 15000,
  // }

  // AI Interaction Memory
  recentInsights: jsonb("recent_insights"),
  // Last 10 insights shown (to avoid repetition):
  // [
  //   { date: "2026-03-02", type: "pace", text: "You're ahead of pace...", dismissed: false },
  //   { date: "2026-03-01", type: "expense_alert", text: "Fuel up 20%...", dismissed: true },
  // ]

  dismissedInsights: jsonb("dismissed_insights"),     // Array of insight IDs the driver swiped away
  insightFeedback:   jsonb("insight_feedback"),        // { helpful: 45, not_helpful: 3 } — tune AI quality

  // Preferences
  preferredLanguage: text("preferred_language").default("hi"), // 'hi','kn','ta','te','mr','bn','ml','gu','en' — see §3.12
  languageDetectedFrom: text("language_detected_from"), // 'phone_locale','registration_city','manual_choice'
  notificationPrefs: jsonb("notification_prefs"),      // { daily_reminder: true, weekly_summary: true, goal_alerts: true }
  aiTone:            text("ai_tone").default("friendly"), // 'friendly', 'direct', 'motivational'

  // Timestamps
  lastInsightAt:   timestamp("last_insight_at"),
  contextVersion:  integer("context_version").default(1), // Increment on schema changes for migration
  createdAt:       timestamp("created_at").defaultNow(),
  updatedAt:       timestamp("updated_at").defaultNow(),
});
```

**Context Update Triggers:**
| Event | What Gets Updated |
|-------|-------------------|
| Driver logs earnings | `financialProfile.avgMonthlyEarnings`, `workPattern.avgDaysPerWeek` |
| Driver logs expense | `financialProfile.avgMonthlyExpenses`, `financialProfile.expenseCategories` |
| AI insight generated | `recentInsights` (append, keep last 10) |
| Driver dismisses insight | `dismissedInsights` (append) |
| Driver rates insight helpful/not | `insightFeedback` counters |
| Goal created/updated | `lifeContext.activeLifeGoals` |
| Vehicle info updated | `vehicleContext.*` |
| Profile updated | `lifeContext.city`, `lifeContext.familySize` |
| Monthly rollover (cron) | Recalculate all rolling averages, stability metrics |

### 5.11 Modify: `driverGoals` — Life Goals Support

Expand the existing schema (section 5.5):

```typescript
export const driverGoals = pgTable("driver_goals", {
  id:          varchar("id").primaryKey().$defaultFn(() => sql`gen_random_uuid()`),
  driverId:    varchar("driver_id").references(() => drivers.id, { onDelete: "cascade" }).notNull(),

  // Goal classification
  category:    text("category").notNull(),           // 'earnings', 'savings', 'debt', 'emergency', 'life', 'vehicle', 'insurance', 'trips'
  type:        text("type").notNull(),               // 'monthly_recurring', 'one_time_target', 'checklist'

  // Goal details
  title:       text("title").notNull(),              // "Earn ₹50K" or "Save for Priya's school"
  emoji:       text("emoji"),                        // 🎯 🏫 🚗 🏠 💰 🛡️ (user-selectable)
  targetValue: numeric("target_value", { precision: 12, scale: 2 }).notNull(),
  currentValue: numeric("current_value", { precision: 12, scale: 2 }).default("0"),

  // For monthly recurring goals
  month:       integer("month"),                     // 1-12 (null for life goals)
  year:        integer("year"),                      // (null for life goals)

  // For life goals (long-term)
  deadline:    timestamp("deadline"),                // Target completion date
  milestoneAmount: numeric("milestone_amount", { precision: 12, scale: 2 }), // Monthly contribution needed

  // Linked data
  linkedVehicleId: varchar("linked_vehicle_id").references(() => driverVehicles.id), // For debt/vehicle goals
  linkedExpenseCategory: text("linked_expense_category"), // Auto-track from expense data

  // Progress
  status:      text("status").default("active"),     // 'active', 'completed', 'abandoned', 'paused'
  completedAt: timestamp("completed_at"),
  streakDays:  integer("streak_days").default(0),    // Consecutive days of progress (for daily goals)

  // AI interaction
  lastAiReview: timestamp("last_ai_review"),         // When AI last commented on this goal
  aiSuggested:  boolean("ai_suggested").default(false), // Was this goal suggested by AI?

  createdAt:   timestamp("created_at").defaultNow(),
  updatedAt:   timestamp("updated_at").defaultNow(),
});
```

**Note:** This replaces the simpler schema in section 5.5. The `month`/`year` fields are kept
for backward compatibility with monthly goals, but new life goals use `deadline` + `milestoneAmount`.

---

## 6. Part E — Technical Specifications

### 6.1 Routing Fix for Standalone Drivers

**Current (broken):**
```
Driver login → isRegistered? → YES → /driver-dashboard (fleet dashboard, empty for standalone)
```

**Fixed:**
```
Driver login → has active organizationId? 
  → YES → /driver-dashboard (fleet view)
  → NO  → /my-dashboard (personal khata view)
  
Navigation (for drivers with org):
  Bottom bar: [Fleet Work] [My Khata] [Profile]

Navigation (for standalone drivers):
  Bottom bar: [Home] [Stats] [Vehicle] [Docs] [More]
```

**Files to modify:**
- `client/src/App.tsx` — Change default driver redirect logic
- `client/src/pages/driver-personal-dashboard.tsx` — Redesign as the primary standalone experience
- `client/src/pages/driver-dashboard.tsx` — Add nav link to personal dashboard

### 6.2 Daily Earnings Quick-Add Flow

**API: Enhanced `POST /api/personal/trips`**

New request format (backwards-compatible):
```json
{
  "date": "2026-03-03",
  "platform": "uber",
  "tripCount": 12,
  "earnings": 2400,
  "incentives": 200,
  "commissionPercent": 25,
  "onlineHours": 8.5,
  "clusterPhotoUrl": "https://r2.../screenshot.jpg",
  "notes": "Good Saturday"
}
```

Auto-calculated by backend:
```json
{
  "commissionAmount": 600,
  "netEarnings": 2000
}
```

### 6.3 Enhanced Dashboard API

**`GET /api/personal/dashboard`** — Enhanced response:

```json
{
  "today": {
    "totalEarnings": 2600,
    "totalExpenses": 480,
    "netProfit": 2120,
    "tripCount": 15,
    "platformBreakdown": [
      { "platform": "uber", "earnings": 2400, "trips": 12 },
      { "platform": "ola", "earnings": 200, "trips": 3 }
    ]
  },
  "month": {
    "totalEarnings": 38400,
    "totalExpenses": 12200,
    "netProfit": 26200,
    "tripCount": 342,
    "avgDailyEarnings": 1920,
    "platformBreakdown": [...],
    "expenseBreakdown": [
      { "category": "fuel", "total": 5500 },
      { "category": "emi", "total": 4500 },
      { "category": "food", "total": 1200 }
    ],
    "dailyTrend": [
      { "date": "2026-03-01", "earnings": 2100, "expenses": 450 },
      { "date": "2026-03-02", "earnings": 1800, "expenses": 380 }
    ]
  },
  "comparison": {
    "vsLastMonth": "+9.2%",
    "bestDay": "Saturday",
    "bestPlatform": "uber"
  },
  "goals": {
    "monthlyEarnings": { "target": 50000, "current": 38400, "percent": 76.8 }
  },
  "vehicle": {
    "totalCostOfOwnership": 185000,
    "monthlyEmi": 15000,
    "fuelCostPerKm": 4.2
  },
  "alerts": [
    { "type": "document_expiry", "message": "DL expires in 15 days", "severity": "warning" },
    { "type": "insurance_expiry", "message": "Insurance expires in 7 days", "severity": "critical" }
  ]
}
```

### 6.4 New API Endpoints (Phase 2)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/personal/platforms` | List available ride platforms with default commissions |
| GET | `/api/personal/vehicles` | List driver's vehicles |
| POST | `/api/personal/vehicles` | Add a vehicle |
| PUT | `/api/personal/vehicles/:id` | Update vehicle info |
| DELETE | `/api/personal/vehicles/:id` | Remove a vehicle |
| GET | `/api/personal/recurring-expenses` | List recurring expenses |
| POST | `/api/personal/recurring-expenses` | Add recurring expense |
| PUT | `/api/personal/recurring-expenses/:id` | Update recurring expense |
| DELETE | `/api/personal/recurring-expenses/:id` | Remove recurring expense |
| GET | `/api/personal/stats` | Advanced analytics (platform comparison, per-km, best day/platform) |
| GET | `/api/personal/goals` | Get current month goals + progress + pace calculation |
| POST | `/api/personal/goals` | Set/update monthly goal (with realistic bounds check) |
| POST | `/api/personal/goals/ai-insight` | AI Goal Coach insight — daily actionable tip (Pro, GPT-4o-mini) |
| GET | `/api/personal/goals/month-review/:month/:year` | AI month-end review — what worked, suggestion for next month |
| GET | `/api/personal/documents/expiring` | Documents expiring within 30 days |
| POST | `/api/personal/trips/ai-extract` | AI earnings screenshot extraction (GPT-4o vision → auto-fill form). Free: 5/mo, Pro: 200/mo |
| POST | `/api/personal/expenses/ai-extract` | AI receipt scanner (fuel/toll/maintenance bills → auto-create expense). Pro only |
| GET | `/api/personal/export/:month/:year` | Export monthly P&L as PDF/CSV (with platform breakdown) |

#### Vehicle Inspection Endpoints (Phase 2)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/personal/inspections` | List all inspections (paginated, filter by type/vehicle/date) |
| GET | `/api/personal/inspections/:id` | Get inspection detail with all photos |
| POST | `/api/personal/inspections` | Start new inspection (type, vehicleId, GPS, odometer) |
| PUT | `/api/personal/inspections/:id` | Update inspection (add notes, mark damage, change status) |
| POST | `/api/personal/inspections/:id/photos` | Upload photo to inspection (multipart, angle, annotations) |
| DELETE | `/api/personal/inspections/:id/photos/:photoId` | Remove a photo from inspection |
| POST | `/api/personal/inspections/:id/complete` | Finalize inspection (locks it, generates PDF report) |
| GET | `/api/personal/inspections/:id/compare/:otherId` | Side-by-side comparison of two inspections (pre vs post) |
| POST | `/api/personal/inspections/:id/share` | Generate shareable link / PDF and send via WhatsApp/email |
| POST | `/api/personal/inspections/accident` | Quick-start accident report (pre-fills type, auto-captures GPS/time/weather) |

#### Life Goals Endpoints (Phase 2)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/personal/goals/all` | ALL goals (monthly + life), with progress auto-calculated |
| POST | `/api/personal/goals/life` | Create life goal (title, emoji, target, deadline, linkedVehicleId) |
| PUT | `/api/personal/goals/:id` | Update any goal (target, deadline, status, currentValue) |
| DELETE | `/api/personal/goals/:id` | Soft-delete (status = 'abandoned') |
| POST | `/api/personal/goals/:id/contribute` | Manual contribution to life goal (amount, note) |
| GET | `/api/personal/goals/:id/timeline` | Monthly progress history for a life goal |

#### AI Context Endpoints (Phase 2)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/personal/ai/context` | Get driver's AI context (for debugging/transparency) |
| PUT | `/api/personal/ai/preferences` | Update language, tone, notification prefs |
| POST | `/api/personal/ai/feedback` | Rate an insight helpful/not helpful |
| POST | `/api/personal/ai/dismiss` | Dismiss an insight (won't repeat) |

#### WhatsApp Summary Endpoints (Phase 3 — Smart Hisaab Time)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/personal/whatsapp/opt-in` | Opt in + set Smart Hisaab Time (slot or exact time, consent timestamp) |
| POST | `/api/personal/whatsapp/opt-out` | Driver opts out (immediate, no questions asked) |
| GET | `/api/personal/whatsapp/status` | Check opt-in status + delivery history + current hisaab_time |
| PUT | `/api/personal/whatsapp/hisaab-time` | Update delivery time preference (slot or exact HH:MM) |
| GET | `/api/personal/whatsapp/time-suggestion` | AI suggests optimal time based on 14+ days of trip data |
| POST | `/api/personal/whatsapp/accept-suggestion` | Driver accepts AI-suggested time change |
| GET | `/api/personal/whatsapp/summary-card` | In-app summary card (for "jab app kholunga" mode drivers) |
| POST | `/api/internal/whatsapp/dispatch-cron` | Cron (every 15 min): find drivers whose hisaab_time is NOW, send summaries |
| POST | `/api/internal/whatsapp/weekly-cron` | Cron (Sunday): send weekly summaries at each driver's morning time |
| POST | `/api/internal/whatsapp/doc-expiry` | Cron: send document expiry alerts via WhatsApp (7-day critical) |
| POST | `/api/internal/whatsapp/shift-end-trigger` | Event: called when 45-min inactivity detected after trip (Phase 3) |

### 6.5 CORS Configuration (A1 — Exact Implementation)

```typescript
// server/index.ts — add BEFORE all routes
import cors from 'cors';

const allowedOrigins = [
  'https://staging-zeroleap.carvach.in',
  'https://fleet.carvach.in',
  'https://zeroleap.carvach.in',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:5000', 'http://localhost:5173'] : []),
];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('CORS: Origin not allowed'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-organization-id'],
}));
```

### 6.6 Token Refresh Fix (A2 — Exact Implementation)

```typescript
// server/routes.ts — refresh-token handler
app.post('/api/auth/refresh-token', authenticateToken, async (req, res) => {
  const user = req.user;
  if (!user) return res.status(401).json({ message: 'Not authenticated' });

  // Re-fetch full user data from DB to rebuild complete token
  const tokenPayload: any = { id: user.id, phoneNumber: user.phoneNumber, userType: user.userType };
  
  if (user.userType === 'admin') {
    const [admin] = await db.select().from(admins).where(eq(admins.id, user.id));
    if (admin) {
      tokenPayload.organizationId = admin.organizationId;
      tokenPayload.isSuperAdmin = admin.isSuperAdmin || false;
      tokenPayload.name = admin.name;
    }
  } else if (user.userType === 'driver') {
    const [driver] = await db.select().from(drivers).where(eq(drivers.id, user.id));
    if (driver) {
      tokenPayload.name = driver.name;
    }
  }

  const newToken = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' });
  res.cookie('token', newToken, { httpOnly: true, secure: true, sameSite: 'strict', maxAge: 7*24*60*60*1000, path: '/' });
  res.json({ message: 'Token refreshed', token: newToken });
});
```

### 6.7 Org Ownership Helper (A4 — Pattern)

```typescript
// server/helpers/orgGuard.ts
async function verifyOrgOwnership(table: any, recordId: string, orgId: string): Promise<boolean> {
  const [record] = await db.select({ orgId: table.organizationId })
    .from(table)
    .where(and(eq(table.id, recordId), eq(table.organizationId, orgId)));
  return !!record;
}

// Usage in every PUT/DELETE:
app.put('/api/admin/vehicles/:id', authenticateToken, async (req, res) => {
  const orgId = req.user.organizationId;
  if (!orgId) return res.status(403).json({ message: 'No org context' });
  
  const owns = await verifyOrgOwnership(vehicles, req.params.id, orgId);
  if (!owns) return res.status(404).json({ message: 'Not found' });
  
  // ... proceed with update
});
```

---

## Appendix A: Files Affected by Track A (Bug Fixes)

| File | Changes |
|------|---------|
| `server/index.ts` | Add CORS, add raw body for webhook, verify NODE_ENV |
| `server/routes.ts` | Token refresh fix (L362-395), assignment.vehicleId fix (L4151-4157), org ownership on 22+ PUT/DELETE endpoints, rate limiting on OTP, driver org header validation, analytics scoping, leave requests scoping, webhook idempotency |
| `shared/schema.ts` | Add `organizationId` to `driver_leave_requests` |
| `capacitor.config.ts` | Environment-based server URL |
| `package.json` | Add `cors`, `express-rate-limit` dependencies |

## Appendix B: Files Affected by Track B (Driver Standalone)

| File | Changes |
|------|---------|
| `shared/schema.ts` | New tables: `driverVehicles`, `recurringExpenses`, `ridePlatforms`, `driverGoals` (expanded for life goals), `vehicleInspections`, `vehicleInspectionPhotos`, `driverAiContext`. Modified: `driverPersonalTrips` (+7 cols), `driverDocuments` (+2 cols), `driverExpenses` (+2 cols) |
| `server/routes/driverPersonal.ts` | Enhanced dashboard, trips POST. New: vehicles CRUD, recurring CRUD, platforms, stats, goals (monthly + life), export |
| `server/routes/driverInspection.ts` | **New file.** Vehicle inspection CRUD, photo upload, PDF generation, side-by-side compare, accident flow, share |
| `server/routes/driverAi.ts` | **New file.** AI context read/update, insight generation, feedback, dismiss, preference update |
| `server/services/aiContext.ts` | **New file.** AI context builder — aggregates financial/work/vehicle/life data into context object for GPT prompts |
| `server/services/inspectionPdf.ts` | **New file.** PDF generation for vehicle inspection reports (4-angle photos + damage notes + metadata) |
| `server/services/whatsappSummary.ts` | **New file.** WhatsApp summary builder — fetches driver data, generates insights, picks title/sign-off by shift-type, builds template variables |
| `server/services/gupshup.ts` | **New file.** Gupshup WhatsApp Business API client — send template messages, handle delivery callbacks |
| `server/services/shiftDetector.ts` | **New file.** Smart Hisaab Time — analyzes 14-day trip patterns, detects shift-end, suggests optimal delivery time |
| `server/crons/whatsappDispatch.ts` | **New file.** Runs every 15 min — finds drivers whose hisaab_time falls in current window, dispatches summaries |
| `server/crons/whatsappWeekly.ts` | **New file.** Sunday cron — sends weekly summaries at each driver's preferred morning time |
| `client/src/App.tsx` | Smart routing for standalone vs fleet drivers |
| `client/src/pages/driver-personal-dashboard.tsx` | Complete redesign as "Digital Khata" with 5-tab layout (Home, Stats, Vehicle, Goals, More) |
| `client/src/components/driver/` | New: `EarningsQuickAdd.tsx`, `ExpenseQuickAdd.tsx`, `VehicleTab.tsx`, `StatsTab.tsx`, `PlatformSelector.tsx`, `GoalTracker.tsx`, `LifeGoalCard.tsx`, `VehicleInspection.tsx`, `InspectionCamera.tsx`, `DamageAnnotator.tsx`, `InspectionCompare.tsx`, `AiInsightCard.tsx` |
| `client/src/i18n/index.ts` | **New file.** i18next setup — language detection (locale, city, manual), dynamic loading |
| `client/src/i18n/locales/hi.json` | **New file.** Hinglish UI strings |
| `client/src/i18n/locales/kn.json` | **New file.** Kanglish (Kannada) UI strings |
| `client/src/i18n/locales/ta.json` | **New file.** Tanglish (Tamil) UI strings |
| `client/src/i18n/locales/en.json` | **New file.** English UI strings |
| `server/i18n/whatsapp-templates/` | **New dir.** Language-specific WhatsApp template builders — daily, weekly, nudge per language |
| `server/i18n/ai-prompts/insight_prompt.ts` | **New file.** Language-aware AI system prompt builder with per-language examples |

## Appendix C: Environment Variables Needed

| Variable | Current Status | Action |
|----------|---------------|--------|
| `NODE_ENV` | Unknown on Railway | Set to `production` |
| `RESEND_API_KEY` | Not confirmed on Railway | Verify and set |
| `CORS_ORIGINS` | Does not exist | Add (comma-separated origins) |
| `APP_SERVER_URL` | Does not exist | Add for Capacitor builds |
| `OPENAI_API_KEY` | Does not exist | Add for GPT-4o (screenshots) and GPT-4o-mini (insights) |
| `GUPSHUP_API_KEY` | Does not exist | Add for WhatsApp Business API (Gupshup) |
| `GUPSHUP_APP_NAME` | Does not exist | Gupshup app identifier for WhatsApp channel |
| `WHATSAPP_TEMPLATE_DAILY` | Does not exist | Meta-approved template ID for daily summary |
| `WHATSAPP_TEMPLATE_WEEKLY` | Does not exist | Meta-approved template ID for weekly summary |

---

*Document version: 2.1 — Added WhatsApp daily/weekly summary, ₹199 pricing, fleet-Pro-included*
*Next action: Start Track A, Phase 1 (P0 bug fixes)*
