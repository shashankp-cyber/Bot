# Zeroleap Platform Vision

> **Version:** 1.0  
> **Date:** 10 February 2026  
> **Status:** Planning / Brainstorm  

---

## 1. Platform Overview

Zeroleap evolves from a fleet management system (FMS) into a **two-sided EV operations platform** that connects:

- **Drivers** — looking for EV driving opportunities (DCO, company-managed, gig)
- **Fleet Owners** — looking to attach their EVs for managed operations and revenue
- **Admin (CarVach)** — orchestrates both sides with content control, approval workflows, and analytics

### Value Proposition

| Stakeholder | What They Get |
|-------------|--------------|
| **Drivers** | Easy onboarding, verified work, digital contracts, attendance tracking |
| **Fleet Owners** | Vehicle utilization, managed drivers, maintenance tracking, revenue transparency |
| **CarVach (Admin)** | Asset-light fleet scaling, driver pool, city-wise expansion data, platform control |

---

## 2. Driver Onboarding Funnel

### 2.1 Current Flow (v1.x)
```
Admin creates driver → Driver gets OTP → Face Registration → Sign Contracts → Dashboard
```

### 2.2 Target Flow (v2.x)
```
Driver signs up (self-service)
  → OTP verification (rate-limited)
  → City check (are we hiring here?)
    → YES: proceed to onboarding
    → NO: save as lead, notify when hiring opens
  → Face Registration
  → Document Upload (DL, Aadhaar, PAN, etc.)
  → Contract Signing (type-specific: DCO / Company / Gig)
  → PENDING APPROVAL
  → Admin reviews & activates
  → Dashboard (attendance, trips, earnings)
```

### 2.3 Driver Statuses (Lifecycle)

| Status | Meaning | Can Access Dashboard? |
|--------|---------|----------------------|
| `interested` | Signed up, not in hiring city or not started onboarding | ❌ |
| `onboarding` | In hiring city, working through steps | ❌ |
| `pending_approval` | Completed all steps, waiting for admin | ❌ |
| `active` | Approved, fully operational | ✅ |
| `inactive` | Deactivated by admin | ❌ |

### 2.4 Onboarding Steps (Multi-Step Wizard)

| Step | Component | Required? | Notes |
|------|-----------|-----------|-------|
| 1 | **Face Registration** | ✅ Always | Camera capture, stored for face verification at check-in |
| 2 | **Document Upload** | ✅ Configurable | Admin defines required docs per driver type |
| 3 | **Contract Signing** | ✅ Configurable | Admin assigns contracts when creating driver or during onboarding |
| 4 | **Pending Approval** | ⏳ Automatic | Shows waiting screen until admin activates |

### 2.5 Driver Types

| Type | Description | Typical Contracts | Typical Documents |
|------|-------------|-------------------|-------------------|
| **DCO** (Driver cum Owner) | Owns their EV, drives for CarVach | Revenue share agreement, SLA | DL, Aadhaar, RC, Insurance, PAN |
| **Company Managed** | Drives company-owned/fleet-owner EVs | Employment terms, NDA | DL, Aadhaar, PAN |
| **Gig/Flexible** | On-demand drivers | Gig agreement | DL, Aadhaar |

---

## 3. Fleet Owner Onboarding Funnel

### 3.1 Target Flow
```
Fleet Owner signs up (self-service)
  → OTP verification (rate-limited)
  → City check (are we expanding here?)
    → YES: proceed to onboarding
    → NO: save as lead, notify when expanding
  → Company Details (name, GST, registration)
  → Document Upload (GST cert, company registration, insurance)
  → Add Vehicles (model, registration, battery specs, photos)
  → Sign Contracts (revenue share, SLA, maintenance terms)
  → PENDING APPROVAL
  → Admin reviews & activates
  → Dashboard (fleet status, revenue, maintenance)
```

### 3.2 Fleet Owner Statuses (Lifecycle)

| Status | Meaning | Can Access Dashboard? |
|--------|---------|----------------------|
| `interested` | Signed up, not in expansion city | ❌ |
| `onboarding` | Working through steps | ❌ |
| `pending_approval` | Completed all steps, waiting for admin | ❌ |
| `active` | Approved, vehicles operational | ✅ |
| `inactive` | Deactivated | ❌ |

### 3.3 Fleet Owner Onboarding Steps

| Step | Component | Required? | Notes |
|------|-----------|-----------|-------|
| 1 | **Company Details** | ✅ Always | Name, GST, contact person, city |
| 2 | **Document Upload** | ✅ Configurable | GST certificate, company registration, insurance |
| 3 | **Add Vehicles** | ✅ At least 1 | Vehicle details, RC upload, photos |
| 4 | **Contract Signing** | ✅ Configurable | Revenue share, SLA terms |
| 5 | **Pending Approval** | ⏳ Automatic | Admin reviews docs + vehicles |

---

## 4. Admin Content Management System

Admin controls what each user type sees throughout the platform.

### 4.1 Content Types

```
Admin → Content Management
├── 📢 Announcements
│   ├── Target: All / Drivers / Fleet Owners
│   ├── Title, body, image (optional)
│   ├── Start date, end date
│   └── Priority: normal / important / urgent
│
├── 📋 Onboarding Configuration
│   ├── Driver Onboarding
│   │   ├── Welcome message & instructions
│   │   ├── Required documents (per driver type)
│   │   └── Contract templates (per driver type)
│   └── Fleet Owner Onboarding
│       ├── Welcome message & instructions
│       ├── Required documents
│       └── Contract templates
│
├── 📄 Required Document Types
│   ├── Name, description
│   ├── Applies to: drivers / fleet_owners / both
│   ├── Required for: DCO / Company / All
│   └── Verification required: yes/no
│
├── 📝 Contract Templates
│   ├── Name, description, PDF
│   ├── Applies to: drivers / fleet_owners
│   ├── Sub-type: DCO / Company / Gig / Revenue Share / SLA
│   └── Version tracking
│
├── 🏙️ City Configuration
│   ├── City name, state, coordinates
│   ├── Driver hiring: open / closed / waitlist
│   ├── Fleet owner expansion: open / closed / waitlist
│   └── Geofence radius
│
└── 🖥️ Landing Page Content
    ├── Driver signup page: headline, subtext, benefits list, images
    └── Fleet owner signup page: headline, subtext, benefits list, images
```

### 4.2 Content-Driven UI Behavior

| User Type | Login Screen | Onboarding | Dashboard | Contracts |
|-----------|-------------|------------|-----------|-----------|
| **Driver** | "Start earning" | Face → Docs → Contracts | Attendance, trips | Driver agreements |
| **Fleet Owner** | "Grow your fleet" | Company → Docs → Vehicles → Contracts | Fleet, revenue | Revenue share, SLA |
| **Admin** | Standard login | N/A | Full management | All templates |

---

## 5. Self-Signup & OTP Rate Limiting

### 5.1 Public Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/signup` | POST | Register interest (name, phone, city, userType) |
| `/api/signup/verify-otp` | POST | Verify OTP and create account |
| `/api/signup/resend-otp` | POST | Resend OTP (rate-limited) |
| `/api/cities/hiring` | GET | Public list of hiring/expansion cities |

### 5.2 OTP Rate Limiting Rules

| Rule | Limit | Window |
|------|-------|--------|
| Per phone number | 3 OTPs | 1 hour |
| Per phone number | 10 OTPs | 24 hours |
| Per IP address | 20 OTPs | 1 hour |
| Cooldown between requests | 60 seconds | Per phone |
| Failed verification attempts | 5 per OTP | Then invalidate |

### 5.3 Implementation Options

- **In-memory Map with TTL** — simplest, works on single Railway instance
- **Redis** — better for multi-instance, Railway has Redis add-on
- **Database table** — `otp_attempts(phone, ip, timestamp, type)` with cleanup cron

---

## 6. Sourcing Agent Capability

### 6.1 How It Works

The self-signup flow doubles as a passive sourcing engine:

1. **Campaign links**: `zeroleap.carvach.in/driver-signup?city=bangalore&ref=linkedin-jan26`
2. **Referral codes**: Existing drivers refer new drivers for bonuses
3. **City waitlists**: Collect interest before launching in a city
4. **Conversion tracking**: signup → onboarding started → completed → approved → first check-in

### 6.2 Sourcing Metrics (Admin Pipeline Tab)

```
Driver Pipeline
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Interested:        150  ████████████████████
Onboarding:         45  ██████
Pending Approval:   12  ██
Active:             89  ███████████
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Fleet Owner Pipeline  
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Interested:         30  ████████████
Onboarding:          8  ███
Pending Approval:    3  █
Active:             15  █████
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

By City:
Bangalore:   50 drivers / 10 fleet owners
Mumbai:      35 drivers / 8 fleet owners
Hyderabad:   20 drivers / 5 fleet owners (not yet launched)
```

### 6.3 Referral System (Future)

| Feature | Description |
|---------|-------------|
| Driver referral | Driver shares code → new driver signs up → both get bonus after 30 days active |
| Fleet owner referral | Fleet owner refers another → bonus after first vehicle attached |
| Campaign tracking | UTM-style params on signup links → track which channels convert best |

---

## 7. Technical Architecture (Schema Changes)

### 7.1 New Tables

```sql
-- City configuration for hiring/expansion
CREATE TABLE cities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  latitude DECIMAL(10, 8),
  longitude DECIMAL(11, 8),
  driver_hiring_status TEXT DEFAULT 'closed',    -- open, closed, waitlist
  fleet_owner_status TEXT DEFAULT 'closed',       -- open, closed, waitlist
  geofence_radius_km INTEGER DEFAULT 50,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Content management
CREATE TABLE platform_content (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_type TEXT NOT NULL,        -- announcement, onboarding_text, landing_page
  target_audience TEXT NOT NULL,     -- all, drivers, fleet_owners
  title TEXT NOT NULL,
  body TEXT,
  image_url TEXT,
  priority TEXT DEFAULT 'normal',    -- normal, important, urgent
  starts_at TIMESTAMP,
  ends_at TIMESTAMP,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW()
);

-- OTP rate limiting
CREATE TABLE otp_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT NOT NULL,
  ip_address TEXT,
  attempt_type TEXT NOT NULL,        -- send, verify
  success BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Signup leads (before account creation)
CREATE TABLE signup_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  phone_number TEXT NOT NULL UNIQUE,
  city TEXT,
  user_type TEXT NOT NULL,           -- driver, fleet_owner
  referral_code TEXT,
  utm_source TEXT,
  utm_campaign TEXT,
  status TEXT DEFAULT 'interested',  -- interested, converted
  created_at TIMESTAMP DEFAULT NOW()
);
```

### 7.2 Schema Modifications

```sql
-- Add status lifecycle to drivers table
ALTER TABLE drivers ADD COLUMN status TEXT DEFAULT 'active';
-- Values: interested, onboarding, pending_approval, active, inactive

-- Add city and driver type
ALTER TABLE drivers ADD COLUMN city TEXT;
ALTER TABLE drivers ADD COLUMN driver_type TEXT;  -- dco, company_managed, gig

-- Add status lifecycle to fleet owners (if not already)
ALTER TABLE fleet_owners ADD COLUMN status TEXT DEFAULT 'active';
ALTER TABLE fleet_owners ADD COLUMN city TEXT;

-- Add audience targeting to required_document_types
ALTER TABLE required_document_types ADD COLUMN applies_to TEXT DEFAULT 'drivers';
-- Values: drivers, fleet_owners, both

-- Add audience targeting to contracts
ALTER TABLE contracts ADD COLUMN applies_to TEXT DEFAULT 'drivers';
-- Values: drivers, fleet_owners, both
ALTER TABLE contracts ADD COLUMN sub_type TEXT;
-- Values: dco, company_managed, gig, revenue_share, sla, nda
```

---

## 8. Implementation Phases

### Phase 1: Enhanced Onboarding (Current Priority)
- [x] Contract assignment by admin when creating driver
- [x] Driver onboarding page (contract signing gate)
- [ ] Add document upload step to onboarding wizard
- [ ] Multi-step onboarding: Face → Documents → Contracts → Done
- [ ] Driver status lifecycle (onboarding → pending_approval → active)
- **Effort:** ~2-3 days
- **Impact:** Proper onboarding flow, document collection before activation

### Phase 2: Self-Signup + Rate Limiting
- [ ] Public `/driver-signup` page (no admin required)
- [ ] OTP rate limiting middleware
- [ ] City-based hiring gate
- [ ] `hiring_cities` table + admin management
- [ ] Signup leads tracking
- **Effort:** ~3-4 days
- **Impact:** Passive driver sourcing, city-wise hiring control

### Phase 3: Fleet Owner Onboarding
- [ ] Fleet owner self-signup flow
- [ ] Fleet owner onboarding wizard (company details → docs → vehicles → contracts)
- [ ] Fleet owner dashboard (separate from driver dashboard)
- [ ] Vehicle attachment flow (add EVs with details + docs)
- **Effort:** ~4-5 days
- **Impact:** Two-sided platform, asset-light scaling

### Phase 4: Admin Content Management
- [ ] Content management tab in admin
- [ ] Announcements system (audience-targeted)
- [ ] Configurable onboarding content per user type
- [ ] Landing page content editor
- **Effort:** ~3 days
- **Impact:** Non-technical content updates, marketing flexibility

### Phase 5: Pipeline & Sourcing Analytics
- [ ] Admin pipeline dashboard (funnel visualization)
- [ ] City-wise metrics
- [ ] Referral system
- [ ] Campaign link tracking (UTM params)
- [ ] Conversion analytics (signup → active)
- **Effort:** ~3-4 days
- **Impact:** Growth tooling, data-driven expansion decisions

---

## 9. App Architecture (User Type Routing)

```
App Launch
  │
  ├── Not logged in
  │   ├── /login (existing drivers/fleet owners)
  │   ├── /driver-signup (new — self-service)
  │   └── /fleet-owner-signup (new — self-service)
  │
  ├── Logged in as Driver
  │   ├── status: interested → "We'll notify you" screen
  │   ├── status: onboarding → /driver-onboarding (wizard)
  │   ├── status: pending_approval → "Under review" screen
  │   ├── status: active → /driver-dashboard
  │   └── status: inactive → "Account deactivated" screen
  │
  ├── Logged in as Fleet Owner
  │   ├── status: interested → "We'll notify you" screen
  │   ├── status: onboarding → /fleet-owner-onboarding (wizard)
  │   ├── status: pending_approval → "Under review" screen
  │   ├── status: active → /fleet-owner-dashboard
  │   └── status: inactive → "Account deactivated" screen
  │
  └── Logged in as Admin
      └── /admin (full management dashboard)
```

---

## 10. Key Design Principles

1. **Mobile-first** — Everything works on a phone in a WebView. Camera capture, signature, document upload.
2. **Self-service** — Minimize admin bottlenecks. Drivers and fleet owners onboard themselves.
3. **Content-driven** — Admin controls messaging without code changes.
4. **City-gated** — Expand only where ready. Build pipeline in upcoming cities.
5. **Type-aware** — Different driver types and fleet owners see different contracts, docs, and content.
6. **Progressive** — Each step unlocks the next. Partial onboarding is saved. Come back anytime.
7. **Auditable** — Every signature, document upload, and approval has timestamps, location, and device info.

---

*This document is a living reference. Update as features are implemented.*
