# FinalCap steering packet — Monday, December 21, 2026

**Period covered:** Monday Dec 14 – Sunday Dec 20, 2026 (Pacific), the 7 most
recent complete days before Dec 21. Today (Dec 21) is a partial day and is
excluded, per the canonical funnel rule. Data pulled Dec 21, 2026. All
telemetry is filtered to FinalCap only (`app = 'finalcap'`); the telemetry
table is shared with other apps and unfiltered reads are never used.
Telemetry window bounds (PT midnights, epoch seconds): 1797235200 –
1797840000, compared with FROM_UNIXTIME.

## 1. FinalCap funnel (canonical, session-based)

| Stage | Sessions | Conversion |
|---|---|---|
| Sessions (any event) | 87 | — |
| App open | 86 | 98.9% of sessions |
| Editor open | 20 | 23.0% of sessions |
| Edit start | 17 | 85.0% of editor opens |
| Edit success | 63 | ⚠️ see note — not a nested stage this week |
| Export start | 5 | — |
| Export success | 5 | 100% of export starts |

⚠️ **Funnel anomaly, flagged plainly (second week):** `edit_success` fired
in 63 distinct sessions while `editor_open` fired in only 20 and
`edit_start` in only 17. The excess is concentrated on one day — Dec 16
(42 edit-success sessions vs 3 editor opens and 2 edit starts). Dec 16 was
also the week's spike day (54 of the week's 87 sessions), and 49 of those
54 sessions were on app version 1.3 (42 distinct anon IDs), against 5
sessions on 1.6 that day. On the other six days the stages roughly nest.
Read this as the old 1.3 build emitting `edit_success` from a path that
does not pass editor_open/edit_start, not as editing volume tripling.
Until that is reconciled, edit_success is not usable as a funnel
conversion stage. Edit errors: 2 sessions. Export fail: 0 sessions.

Revenue stages, same window (distinct sessions): paywall view 77 → plan
select 4 → purchase start 4 → purchase cancelled 2 → **purchase success
3 sessions (7 events)**. Telemetry paywall→purchase is 3.9% (3/77) — but
see §2: no paid purchase appears in either sales ledger, and at least one
of the three coincides exactly with a sandbox renewal, so **paid
paywall→purchase is still 0%**. Trial starts: **0** (zero by design —
FinalCap has no trial product; flag loudly if ever nonzero). Restore
taps: 6 sessions. Paywall triggers: 77 sessions.

Daily sessions in the window: Dec 14: 3, Dec 15: 2, Dec 16: 54, Dec 17: 5,
Dec 18: 9, Dec 19: 7, Dec 20: 7. One spike day (Dec 16, driven by the 1.3
build) accounts for 54 of the week's 87 sessions; excluding it, the week
ran at ~5.5 sessions/day, in line with prior weeks.

Like-for-like vs the previous packet's window (Dec 7 – Dec 13): sessions
35 → 87 (+149%, Dec 16 spike); app opens 35 → 86; editor opens 8 → 20;
edit starts 8 → 17; edit successes 27 → 63 (anomaly above — not
comparable); export starts 3 → 5; export successes 2 → 5; paywall views
26 → 77; plan selects 2 → 4; purchase starts 2 → 4; purchase cancelled
2 → 2; purchase success 0 → 3 telemetry sessions (no paid sale — see §2).

What moved: volume and paywall reach rose sharply, but almost entirely
on the Dec 16 1.3-build spike; purchase intent doubled (starts 2 → 4,
plan selects 2 → 4) and exports recovered to 5/5 successful. What did not
move: paid conversion — zero again in every sales ledger (seventh
straight week at zero paid).

Registered users (FinalCap DB `users`): **1,017 total** (was 939), **78**
created in the window (was 40). Users flagged with a subscription: **7**
(was 6) — one flagged user was created in the window (Dec 18). A flag in
the users table is not a sales ledger: no paid purchase corresponding to
it appears in §2, so it is not counted as a sale.

## 2. Purchases — three ledgers, kept separate

### App Store (ledger of record for iOS sales)
**3 server-verified transactions in the window — all sandbox renewals,
$0 real revenue.** All three are Pro Monthly
(`com.ragnus.w2.subscription.monthly`), all for the same user (user_id 7,
the Oct 24 subscriber), all sharing the one original transaction
2000001274458607 from the Dec 2 sandbox/TestFlight purchase, created
Dec 14 17:49:57, Dec 18 23:51:22, and Dec 20 04:45:45 UTC, each expiring
~1–2 days after creation — the accelerated-renewal signature of a sandbox
subscription, with transaction IDs in Apple's 2000… sandbox range. These
are renewals of one sandbox subscription, **not three sales and not one
paid sale**. `apple_transactions` now holds 13 rows all-time.

The App Store Connect sales mirror (`asc_sales_mirror`, app 6815060815)
confirms: in the window (rows through Dec 19; last sync Dec 21 11:27 UTC,
status ok), only free-download (1F, 9 units) and free-subscription (7F,
15 units) rows, all at $0.00 proceeds. **Zero paid subscription rows.**
Dec 20 is not yet in the mirror and remains subject to Apple's posting
lag. App Store Connect's own posted figures remain the system of record.

### Stripe (web sales ledger)
**No completed FinalCap web purchase is recorded for the window.**
`product_entitlements` has 0 rows of any source created in the window.
The only Stripe-sourced entitlement in FinalCap's DB remains a GBK
Compose Pro Yearly (created Oct 31, outside the window) — not a FinalCap
sale. This line rests on the app's own records (`product_entitlements`,
source='stripe': 0 rows in the window); a direct read of the Stripe
account was not performed for this packet.

### Telemetry (event counts — not a sales ledger)
**3 `purchase_success` sessions (7 events)** in the window — Dec 15
(1 session, 3 events, iOS 1.6 build 66), Dec 16 (1 session, 3 events,
iOS 1.6 build 69), and Dec 18 (1 session, 1 event, iOS 1.3 build 14) —
and **0** `trial_start` events. The Dec 18 event at 23:51:21 UTC
coincides to the second with the sandbox renewal recorded in
`apple_transactions` that minute, so at least that one is sandbox, not a
paid sale; no sales ledger corroborates the other two as paid either.
Telemetry counts events the app emitted, not money. It is shown only to
corroborate the funnel and is never added to either sales ledger.

Admin-panel cross-check: not available this run. The funnel data loads
behind the authenticated admin session, which this run does not have.
The DB reads above are the same source the panel reads.

## 3. Apple Search Ads state — read-only, LIVE read Dec 21, 2026

**Live read this run** (signed in to Apple Ads Advanced, GrepAwk LLC
account 26742290, saved Apple ID login, no verification code required;
read-only — nothing created, edited, paused, or unpaused):

- **The Dec 18 hold has cleared.** All four campaigns show Status
  "Running", and every ad group shows "Running". No "On hold", "pending
  review", or hold reason appears anywhere, and there are no new
  notifications. The PPO-review hold recorded at launch is over; ads are
  serving.
- **Packet window (Dec 14–20, 2026, as shown by Apple's date filter):**
  Brand $0.00 / 0 impressions / 0 taps / 0 installs; Category **$6.12 /
  17 / 3 / 1**; Competitors **$15.62 / 247 / 14 / 2**; Discovery
  **$9.71 / 450 / 12 / 2**. **Totals: $31.45 spend, 714 impressions,
  29 taps, 5 installs.** Apple shows identical figures for Dec 18–20
  alone, i.e. all of this activity is Dec 18–20 — nothing spent before
  the Dec 18 launch.
- **Cumulative since launch (Dec 18–21, 2026, as shown):** Brand $0.00 /
  0 / 0 / 0; Category $6.12 / 23 / 3 / 1; Competitors $20.04 / 373 / 18 /
  4; Discovery $11.39 / 893 / 14 / 3. **Totals: $37.55 spend, 1,289
  impressions, 35 taps, 8 installs** (the increase over the window is
  Dec 21 partial-day activity; reporting is not real-time and may lag
  ~3 hours, per Apple's on-page caveat; reporting timezone UTC).
- **Attributed purchases: not shown.** The campaigns report offers no
  purchases/conversions metric (checked the column editor) — that is
  "not displayed", not a confirmed zero. The sales ledgers in §2, which
  are the record for purchases, show zero paid purchases in the window.
- Cost per install so far: $31.45 / 5 = **$6.29/install** in the window;
  $37.55 / 8 = **$4.69/install** cumulative. Brand has spent $0 and
  delivered 0 impressions — no brand demand captured yet.
- The Meta route stays parked (it needs a SKAdNetwork build that was
  never built); Meta ads state was not checked.

## 4. Verdict: KEEP — serving, but insufficient data to judge purchase CPA

The math, on this week's own numbers:

- Spend is live at the decided **$20/day**. Actual: **$31.45 in the
  window (Dec 18–20, 3 serving days)** and **$37.55 cumulative** through
  Dec 21 — well under the $20/day pace while campaigns ramp.
- Install CPA is $6.29 (window) / $4.69 (cumulative). That is an
  *install* cost, not a purchase CPA: month-1 break-even needs
  **purchase CPA ≤ $8.49** net and the 6-month ceiling is **~$51 per
  purchase**. With **zero paid purchases** in every sales ledger and no
  purchase metric displayed in Apple Ads, purchase CPA is currently
  undefined (∞ on confirmed purchases), not $6.29.
- The **$200 zero-purchase tripwire has NOT been hit**: cumulative spend
  is $37.55 of the $200. At $20/day it would be reached in roughly
  8 more days if spend runs at full pace and no purchase lands.
- Sample is far below the plan's own judging rule (~50 installs per
  campaign): the best campaign has 2 installs in the window. No
  keep/kill call on purchase economics can be made on 5 installs.
- The funnel the spend lands on is unchanged on the number that matters:
  paid paywall→purchase is still 0%, for the seventh straight week. The
  week's telemetry purchase_success sessions are uncorroborated by any
  sales ledger and at least one is a sandbox renewal.

So: the launch gate that blocked every prior edition is gone — the
account exists, the campaigns are built to spec, the review hold
cleared, and ads are serving at a $4.69–$6.29 cost per install, which
leaves mathematical room *if* installs convert to purchases at even a
modest rate (at $6.29/install, a ≥12.3% install→purchase rate would
clear the $51 6-month ceiling; ≥74% would be needed for month-1
$8.49 payback, which is not the bar). Nothing yet shows that they do.
**Keep the $20/day running, change nothing, and let the tripwire do its
job.**

**Revisit triggers** (any one changes next week's verdict):
1. **$200 cumulative spend with zero paid purchases** in a sales ledger
   → pause immediately and review, per the tripwire. This is the most
   likely trigger and could arrive before next Monday.
2. The first **paid** purchase lands in any sales ledger (a
   sandbox/TestFlight transaction does not count), or Apple Ads begins
   displaying attributed purchases — purchase CPA becomes computable
   and is judged against $8.49 (month-1) / ~$51 (6-month ceiling).
3. Any campaign reaches ~50 installs — per-campaign keep/kill becomes
   judgeable instead of anecdotal.
4. Brand still shows 0 impressions after a full serving week — the
   brand-defense campaign is capturing nothing and its $2/day is better
   moved or the terms revisited at the weekly review (no mid-week
   changes).
5. The `edit_success` nesting anomaly (now traced mainly to the 1.3
   build on Dec 16) is explained or fixed, so the core funnel stages
   are comparable again week to week.
