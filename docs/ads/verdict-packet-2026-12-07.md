# FinalCap steering packet — Monday, December 7, 2026

**Period covered:** Monday Nov 30 – Sunday Dec 6, 2026 (Pacific), the 7 most
recent complete days before Dec 7. Today (Dec 7) is a partial day and is
excluded, per the canonical funnel rule. Data pulled Dec 7, 2026. All
telemetry is filtered to FinalCap only (`app = 'finalcap'`); the telemetry
table is shared with other apps and unfiltered reads are never used.
Telemetry window bounds (PT midnights, epoch seconds): 1796025600 –
1796630400, compared with FROM_UNIXTIME.

## 1. FinalCap funnel (canonical, session-based)

| Stage | Sessions | Conversion |
|---|---|---|
| Sessions (any event) | 24 | — |
| App open | 24 | 100% of sessions |
| Editor open | 11 | 45.8% of sessions |
| Edit start | 9 | 81.8% of editor opens |
| Edit success | 8 | 88.9% of edit starts |
| Export start | 5 | 62.5% of edit successes |
| Export success | 5 | 100% of export starts |

Revenue stages, same window (distinct sessions): paywall view 20 → plan
select 4 → purchase start 4 → purchase cancelled 3 → **purchase success
1**. Paywall→purchase **5.0% (1/20)** on telemetry sessions — but see §2:
that one success is a sandbox/TestFlight transaction, not a paid sale, so
paid paywall→purchase conversion is still **0%**. Sessions→purchase 4.2%
(1/24) telemetry, 0% paid. Trial starts: **0** (zero by design — FinalCap
has no trial product; flag loudly if ever nonzero). Edit errors: 1
session. Restore taps: 4 sessions. Paywall triggers: 21 sessions.

Daily sessions in the window: Nov 30: 1, Dec 1: 2, Dec 2: 12, Dec 3: 4,
Dec 4: 1, Dec 5: 2, Dec 6: 2. Half the week's sessions (12/24) landed on
Dec 2 — the day FinalCap 1.5 went live and the day of the sandbox
purchase below.

Like-for-like vs the previous packet's window (Nov 23 – Nov 29): sessions
30 → 24 (−20%); app opens 30 → 24; editor opens 10 → 11; edit starts
12 → 9; edit successes 11 → 8; export starts 3 → 5; export successes
3 → 5; paywall views 23 → 20; plan selects 2 → 4; purchase starts 2 → 4;
purchase cancelled 2 → 3; purchase success 0 → 1 (sandbox — see §2).

What moved: the revenue funnel completed end-to-end for the first time
ever — `purchase_success` fired on Dec 2, closing the long-standing
telemetry instrumentation gap (the event now demonstrably emits on a
purchase). Purchase intent doubled again (starts 2 → 4, plan selects
2 → 4) and exports recovered (3 → 5, 100% success). Volume eased
(30 → 24 sessions) and concentrated on the Dec 2 release day. What did
not move: paid conversion — the week's only completed purchase is a
sandbox transaction, and no sales ledger records a real paid purchase
(fifth straight week at zero paid).

Registered users (FinalCap DB `users`): **899 total** (was 874), **25**
created in the window (was 33), 5 flagged with a subscription (unchanged
at 5).

## 2. Purchases — three ledgers, kept separate

### App Store (ledger of record for iOS sales)
**4 server-verified transactions in the window — all sandbox, $0 real
revenue.** `apple_transactions` now holds 5 rows all-time. The four new
rows are all Pro Monthly (`com.ragnus.w2.subscription.monthly`), all for
the same user (user_id 7, the Oct 24 subscriber), all sharing one
original transaction (2000001274458607), created Dec 2 23:53:08,
Dec 5 01:06:51, Dec 6 04:37:20, and Dec 7 03:41:11 UTC (= Dec 6 PT,
inside the window), each expiring ~1 day after the previous — the
accelerated-renewal signature of a sandbox/TestFlight subscription, with
transaction IDs in Apple's 2000… sandbox range. This is the Dec 2
TestFlight purchase and its sandbox renewals, **not four sales and not
one paid sale**.

The App Store Connect sales mirror (`asc_sales_mirror`, app 6815060815)
confirms: in the window (rows through Dec 5; last sync Dec 7 11:27 UTC,
status ok), only free-download (1F) and free-subscription (7F) units, all
at $0.00 proceeds. **Zero paid subscription rows.** Dec 6 is still
subject to Apple's posting lag. App Store Connect's own posted figures
remain the system of record.

### Stripe (web sales ledger)
**No completed FinalCap web purchase is recorded for the window.** The
only Stripe-sourced entitlement in FinalCap's DB remains a GBK Compose
Pro Yearly (created Oct 31, outside the window) — not a FinalCap sale.
This line rests on the app's own records (`product_entitlements`,
source='stripe': 0 rows in the window); a direct read of the Stripe
account was not performed for this packet.

### Telemetry (event counts — not a sales ledger)
**1** `purchase_success` event in the window — the first ever for
`app = 'finalcap'` (Dec 2 23:53:08 UTC, matching the sandbox transaction
above to the second) — and **0** `trial_start` events. Telemetry counts
events the app emitted, not money. It is shown only to corroborate the
funnel and is never added to either sales ledger. The instrumentation
gap flagged since October is now closed: `purchase_success` fires on a
(sandbox) purchase, so ASA ROI will be measurable in the funnel once
spend exists.

Admin-panel cross-check: not available this run. The funnel data loads
behind the authenticated admin session, which this run does not have.
The DB reads above are the same source the panel reads.

## 3. Apple Search Ads state — read-only (Dec 7, 2026)

- **Apple Ads Advanced account: does not exist yet** (as recorded; no new
  account recorded since last week's packet). Account creation + payment
  at ads.apple.com is the user's step; nothing spends until then. The
  paste-ready campaign spec was delivered Dec 3, 2026 (Brand $2/day,
  Category $10/day, Competitors $5/day, Discovery $3/day, US only) and is
  activated only on his go.
- **Campaigns: none created.** Brand / Category exact / Competitors exact /
  Discovery exist only as a plan
  (`~/workspace/finalcap-v101/apple-search-ads-plan.md`).
- **Spend / installs / purchases: $0 / none.** The decision log
  (`ads-decision-log.md`) does not exist yet — it starts the day spend
  starts.
- Nothing was created, edited, paused, or unpaused in preparing this
  packet. The Meta route stays parked (it needs a SKAdNetwork build that
  was never built); Meta ads state was not checked.

## 4. Verdict: STAY DARK

The math, on this week's own numbers:

- A launch at the decided **$20/day = $140/week**. The funnel produced
  **0 paid purchases this week at $0 of ad spend**; the one telemetry
  purchase success is a sandbox/TestFlight transaction. Paid
  paywall→purchase is **0% (0/20 paid)**; 24 sessions/week.
- Month-1 break-even needs CPA ≤ **$8.49** net. At $140/week that requires
  **~16.5 purchases/week** — against an organic paid baseline of zero, on
  20 paywall views/week.
- The 6-month ceiling CPA is **~$51**. At $140/week that still requires
  **~2.7 purchases/week** — against an organic paid baseline of zero.
- The **$200 zero-purchase tripwire** would be hit after **10 days** at
  $20/day with no purchase.
- This is the fifth straight week with zero paid purchases in every
  sales ledger. One real purchase is worth $9.99/mo gross — $8.49 net at
  the 15% Small Business rate. There is no trial funnel for spend to
  amplify (trial starts 0 by design).

Progress worth naming: two of the four standing launch gates moved this
week. The `purchase_success` telemetry gap is closed (fired Dec 2), and
purchase intent is real and rising (4 starts, 4 plan selects on 20
paywall views). What has not happened is the only thing that pays for
ads: a stranger paying $9.99. The Dec 2 completion proves the pipe works
end-to-end in TestFlight; it is not evidence the paywall converts paid
traffic.

Two gates still block a launch: (1) the Apple Ads account does not exist
yet — the user's step at ads.apple.com, followed by campaigns built to
spec and read back, activated only on his go word; (2) on the numbers, a
$20/day launch into a paywall with zero paid conversions cannot pencil
out even once the account exists.

**Revisit triggers** (any one reopens the question at a future weekly
review):
1. The Apple Ads account exists and the four campaigns are built to spec
   and read back.
2. The first organic **paid** purchase lands in any sales ledger (a
   sandbox/TestFlight transaction does not count), or paid
   paywall→purchase reaches 10%+ over a complete week (at 20 paywall
   views/week, ~2 purchases/week — close to the ~2.7/week the 6-month
   CPA ceiling requires).
3. ~~The `purchase_success` telemetry gap is closed~~ — **met Dec 2,
   2026** (first event fired, sandbox purchase). Remaining: none on this
   trigger.
4. Purchase starts keep converting instead of cancelling (this week:
   4 starts, 3 cancelled, 1 sandbox success — the pattern is improving
   but the success was not paid).

Until then, spend stays at $0 and nothing launches.
