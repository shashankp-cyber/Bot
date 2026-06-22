# MMT Integration — Complete API Guide

## What's Built

✅ **MMT Pre-Booking API** — search, block, paid, cancel, landed, booking details (all aligned with MMT's official spec)
✅ **Post-Booking APIs** — assign chauffeur, tracking events, location updates, payment details, detach trip
✅ **Live Tracking Page** — `/track/:bookingRef` shows real-time vehicle GPS on a map
✅ **Multi-Vendor GPS Sync** — polls RM / Track360 APIs every 10s, updates vehicle GPS
✅ **Auto GPS → MMT Push** — pushes vehicle location to MMT every 30s during active trips
✅ **Admin Dashboard** — manage MMT bookings, assign vehicles/drivers, trigger trip events

---

## Architecture

```
MMT ──(Basic Auth)──► Zeroleap Pre-Booking API (search/block/paid/cancel/landed/details)
                              │
                              ▼
                      Railway PostgreSQL DB (mmt_bookings table)
                              │
Admin Dashboard ──(JWT)──► Post-Booking Admin APIs
                              │
                              ├─► MMT Staging API (assign, track events, location, payment)
                              │     https://cabs-partners-staging.makemytrip.com/tracking/pp2
                              │
                              └─► Multi-Vendor GPS Service ──► MMT Update Location (every 30s)
                                    ├── RM / Surakshit Safar (3 vehicles)
                                    └── Track360 (10 vehicles, 8 matched)
```

---

## API Endpoints — Full Reference

### Pre-Booking Endpoints (MMT calls us)

All require **Basic Auth** — `zeroleap:zeroleap@1234`
Base URL: `https://chalak.app`

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/mmt/prebooking/search` | Search available vehicles (returns car_types with fares) |
| POST | `/mmt/prebooking/block` | Block/hold a vehicle for 30 minutes |
| POST | `/mmt/prebooking/paid` | Confirm booking (returns `trip_url`) |
| POST | `/mmt/prebooking/cancel` | Cancel a booking |
| POST | `/mmt/prebooking/landed` | Mark passenger as landed at pickup |
| POST | `/mmt/prebooking/booking/details` | Query current booking status |

### Post-Booking Admin Endpoints (we call these + MMT staging API)

All require **JWT Bearer token** (admin role)
Base URL: `https://chalak.app/api`

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/admin/mmt/stats` | Dashboard statistics |
| GET | `/admin/mmt/bookings` | List all bookings |
| GET | `/admin/mmt/bookings/:id` | Get single booking |
| PUT | `/admin/mmt/bookings/:id` | Update vehicle/driver/status assignment |
| POST | `/admin/mmt/bookings/:id/assign` | Assign/reassign chauffeur + vehicle to MMT |
| POST | `/admin/mmt/bookings/:id/unassign` | Remove chauffeur assignment from MMT |
| POST | `/admin/mmt/bookings/:id/detach` | Detach trip (can't service — may incur penalties) |
| POST | `/admin/mmt/bookings/:id/track-event` | Fire tracking event (start/arrived/boarded/alight/not_boarded) |
| POST | `/admin/mmt/bookings/:id/update-location` | Manual GPS push to MMT |
| GET | `/admin/mmt/bookings/:id/payment-details` | Fetch payment details from MMT |

### Live Tracking & GPS

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/mmt/track/:ref` | JSON vehicle position (public tracking page) |
| GET | `/track/:ref` | HTML live tracking page with map |
| GET | `/api/admin/mmt/gps/status` | GPS sync service status |
| POST | `/api/admin/mmt/gps/sync` | Trigger manual GPS sync cycle |

---

## Booking Lifecycle Flow

```
1. MMT → POST /search
   └── Returns available vehicles with fares, model names, combustion_type

2. MMT → POST /block
   └── Creates booking (status=HOLD), returns reference_number + verification_code + trip_end_verification_code

3. MMT → POST /paid  (within 30 minutes of block)
   └── Confirms booking (status=CONFIRMED), stores amount_to_be_collected/platform_fee/booking_gst
   └── Returns trip_url for live tracking

4. Admin → PUT /bookings/:id  (assign vehicle + driver)
   └── Sets vehicleId + driverId on the booking

5. Admin → POST /bookings/:id/assign
   └── Calls MMT Assign Chauffeur API with driver name, phone, vehicle details

6. Admin → POST /bookings/:id/track-event  { event: "start" }
   └── Calls MMT Start API, sets tripState=STARTED
   └── GPS auto-push to MMT begins (every 30s)

7. Admin → POST /bookings/:id/track-event  { event: "arrived" }
   └── Calls MMT Arrived API, sets tripState=ARRIVED

8. Admin → POST /bookings/:id/track-event  { event: "boarded" }
   └── Calls MMT Boarded API, sets tripState=BOARDED

9. Admin → POST /bookings/:id/track-event  { event: "alight" }
   └── Calls MMT Alight API, sets tripState=ALIGHTED, status=TRAVELLED
   └── GPS auto-push stops

   OR

9b. Admin → POST /bookings/:id/track-event  { event: "not_boarded" }
    └── Calls MMT Not Boarded API, sets status=NOT_TRAVELLED
```

### Booking Status Values
| Status | Meaning |
|--------|---------|
| `HOLD` | Blocked, awaiting payment confirmation |
| `CONFIRMED` | Paid and confirmed |
| `CANCELLED` | Cancelled by MMT or partner |
| `TRAVELLED` | Trip completed (alight event fired) |
| `NOT_TRAVELLED` | Passenger didn't board |
| `MISSING` | Booking not found |

### Trip State Values (post-booking tracking)
| State | Trigger |
|-------|---------|
| `STARTED` | Driver left for pickup |
| `ARRIVED` | Driver arrived at pickup |
| `BOARDED` | Passenger boarded |
| `ALIGHTED` | Passenger dropped off |
| `NOT_BOARDED` | Passenger didn't show up |

---

## Request/Response Examples

### Search Request
```bash
curl -X POST https://chalak.app/mmt/prebooking/search \
  -u zeroleap:zeroleap@1234 \
  -H "Content-Type: application/json" \
  -d '{
    "source": {"address": "Airport", "latitude": 28.5562, "longitude": 77.1, "city": "Delhi"},
    "destination": {"address": "City Center", "latitude": 28.6304, "longitude": 77.2177, "city": "Delhi"},
    "trip_type": "ONE_WAY",
    "start_time": "2025-11-25T10:00:00",
    "end_time": null,
    "search_id": "search-123",
    "vendor_id": "v001",
    "partner_name": "MMT",
    "search_tags": ["B2C"],
    "one_way_distance": 25
  }'
```

### Search Response
```json
{
  "response": {
    "distance_booked": 25,
    "is_instant_search": false,
    "is_instant_available": false,
    "start_time": "2025-11-25 10:00:00",
    "is_part_payment_allowed": false,
    "communication_type": "PRE",
    "verification_type": "OTP",
    "airport_tags": [],
    "car_types": [
      {
        "sku_id": "sku-ada15499",
        "type": "sedan",
        "subcategory": "basic",
        "model": "Tata Tigor",
        "make_year": 2023,
        "pax_capacity": 4,
        "luggage_capacity": 2,
        "combustion_type": "Electric",
        "carrier": true,
        "cancellation_rule": "FLEXI",
        "fare_details": {
          "base_fare": 14500,
          "per_km_charge": 18.0,
          "per_km_extra_charge": 18.0,
          "extra_time_fare": { "rate": 100, "applicable_time": 30 },
          "night_charges": {
            "applicable_time_from": 22,
            "applicable_time_till": 6,
            "amount": 250,
            "is_applicable": true
          },
          "waiting_charges": {
            "free_waiting_time": 45,
            "applicable_time": 30,
            "amount": 100,
            "is_applicable": true
          },
          "toll_charges": {
            "is_applicable": true,
            "amount": 0
          }
        },
        "amenities": {
          "features": {
            "vehicle": ["AC", "GPS Tracking", "Electric Vehicle"],
            "driver": ["Verified", "Experienced"],
            "services": ["24x7 Support", "Live Tracking"]
          }
        }
      }
    ]
  }
}
```

### Block Response
```json
{
  "response": {
    "success": true,
    "reference_number": "BR-f63a67c766",
    "verification_code": "4821",
    "trip_end_verification_code": "7392",
    "is_verified": true
  },
  "error": null,
  "code": null
}
```

### Paid Response
```json
{
  "response": {
    "success": true,
    "trip_url": "https://chalak.app/track/BR-f63a67c766"
  },
  "error": null,
  "code": null
}
```

### Booking Details Response
```json
{
  "response": {
    "status": "CONFIRMED",
    "failure_reason": null,
    "reference_number": "BR-f63a67c766",
    "verification_code": "4821",
    "trip_end_verification_code": "7392"
  },
  "error": null,
  "code": null
}
```

### Assign Chauffeur (Admin)
```bash
curl -X POST https://chalak.app/api/admin/mmt/bookings/BOOKING_ID/assign \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json"
```
Response:
```json
{
  "success": true,
  "action": "assign",
  "mmtResponse": { "response": { "success": true }, "error": null, "code": "ok" }
}
```

### Track Event (Admin)
```bash
curl -X POST https://chalak.app/api/admin/mmt/bookings/BOOKING_ID/track-event \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "event": "start" }'
```
Events: `start`, `arrived`, `boarded`, `alight`, `not_boarded`

Response:
```json
{
  "success": true,
  "event": "start",
  "tripState": "STARTED",
  "mmtResponse": { "response": { "trip_state": "STARTED" }, "error": null, "code": "ok" }
}
```

### Update Location (Admin / manual)
```bash
curl -X POST https://chalak.app/api/admin/mmt/bookings/BOOKING_ID/update-location \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "latitude": 28.4895, "longitude": 77.0923 }'
```
Note: Location is pushed **automatically every 30s** by the GPS sync service during active trips. Manual push is optional.

### Detach Trip (Admin)
```bash
curl -X POST https://chalak.app/api/admin/mmt/bookings/BOOKING_ID/detach \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

### Payment Details (Admin)
```bash
curl -X GET https://chalak.app/api/admin/mmt/bookings/BOOKING_ID/payment-details \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

---

## Environment Variables

```env
# MMT Pre-Booking Auth
MMT_BASIC_USER=zeroleap
MMT_BASIC_PASS=zeroleap@1234
MMT_ORG_ID=default-org-0001

# MMT Post-Booking Staging API
MMT_STAGING_BASE_URL=https://cabs-partners-staging.makemytrip.com/tracking/pp2
MMT_API_KEY=<your-mmt-api-key>

# GPS Sync
GPS_SYNC_ENABLED=true
GPS_SYNC_INTERVAL_MS=10000

# MMT Location Push (auto-push during active trips)
MMT_LOCATION_PUSH_ENABLED=true

# App URL (for trip_url in paid response)
APP_URL=https://chalak.app
```

---

## Database Schema (mmt_bookings)

Key columns:
| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `reference_number` | TEXT | Our booking reference (BR-xxx) |
| `order_reference_number` | TEXT | MMT's booking ID (from Paid) |
| `sku_id` | TEXT | Vehicle SKU from search |
| `status` | TEXT | HOLD / CONFIRMED / CANCELLED / TRAVELLED / NOT_TRAVELLED |
| `trip_state` | TEXT | STARTED / ARRIVED / BOARDED / ALIGHTED / NOT_BOARDED |
| `vehicle_id` | UUID | Assigned vehicle |
| `driver_id` | UUID | Assigned driver |
| `verification_code` | TEXT | 4-digit OTP for pickup |
| `trip_end_verification_code` | TEXT | 4-digit OTP for drop-off |
| `amount_to_be_collected` | INTEGER | Amount driver collects (paise) |
| `platform_fee` | INTEGER | MMT fee (paise) |
| `booking_gst` | INTEGER | GST (paise) |
| `chauffeur_assigned_at` | TIMESTAMP | When Assign API was called |
| `mmt_assign_response` | JSONB | Last assign/reassign response from MMT |

---

## File Structure

```
server/
├── routes/
│   └── mmt.ts                          ← All MMT endpoints (pre-booking + admin + post-booking)
├── services/
│   ├── mmtApiClient.ts                 ← HTTP client for MMT staging API (assign, track, payment)
│   ├── multiVendorGpsService.ts        ← GPS sync + auto MMT location push
│   └── gpsVendors/                     ← RM, Track360, Aditi vendor adapters
shared/
└── schema.ts                           ← mmtBookings table + vehicle fields (Drizzle ORM)
migrations/
├── 0012_add_mmt_bookings.sql           ← MMT bookings table
├── 0013_add_vehicle_mmt_fields.sql     ← Vehicle make_year, seating, mmt_type
└── 0014_add_mmt_postbooking_fields.sql ← Post-booking columns (trip_state, assign, financial)
client/
└── src/components/admin/mmt-tab.tsx    ← Admin UI for MMT bookings
```

---

## Fleet Details

| Vehicle | Type | Count | combustion_type | Model (MMT spec) |
|---------|------|-------|-----------------|-------------------|
| TATA TIGOR XPRES-T | sedan | 28 | Electric | Tata Tigor |
| MG ZS EV | SUV | 22 | Electric | MG ZS |
| Mahindra XUV 400 | SUV | 19 | Electric | XUV400 |

GPS Sources: **RM/Surakshit Safar** (3 vehicles) + **Track360** (10 vehicles, 8 matched) = 11 vehicles with live GPS

---

## MMT Official API Reference

Full spec: https://incabsapipartnerdocumentationv3.docs.apiary.io/

Key rules from the spec:
- **Model names are case-sensitive** — must match exactly: `Tata Tigor`, `XUV400`, `MG ZS`
- **combustion_type values**: `Petrol`, `Diesel`, `Electric`, `CNG`
- **Chauffeur/vehicle IDs**: max 10 characters
- **Mobile numbers**: 10 digits, no +91 prefix
- **Tracking timestamps**: milliseconds (not seconds)
- **Tracking events are sequential**: start → arrived → boarded → alight
- **Update Location**: mandatory every 30 seconds during active trips
- **Block → Confirm window**: 30 minutes
- **Alight lat/lng**: must NOT be near pickup location
