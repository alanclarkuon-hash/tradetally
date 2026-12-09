# Hermes portfolio snapshot API v1

Trade Tally serves one read-only snapshot per review at
`GET /api/v1/integrations/portfolio/snapshot`. Send the dedicated credential
as `Authorization: Bearer <credential>`. With no query, the response covers
the grant's accounts. To request a subset, repeat the `accountId` query key with
each approved account UUID. An unknown or disallowed account rejects the whole
request. Only this method and route accept the credential.

## Snapshot and coverage

- A single PostgreSQL read-only, repeatable-read transaction reads account,
  position and plan state. A new request creates a new snapshot. A position or
  plan edit committed during a read is visible on the next read.
- Each response contains `schemaVersion`, `snapshotId`, `snapshotVersion`,
  `retrievedAt`, `requestedAccounts`, `coveredAccounts`, `accountCoverage`,
  `recordCount`, `complete`, `consistent`, `errors`, `omittedRecords` and
  `positions`. Both snapshot identifiers are the same per-response UUID in v1.
  Verify the account set and that `recordCount` equals the length of `positions`
  and the sum of account record counts.
- `complete` means all requested accounts have usable, sufficiently recent
  broker position snapshots. A missing plan or optional field has its own
  reason. `consistent` means the read is internally coherent. For example, a
  stale account can be incomplete with a consistent database read, while a
  broker sync in progress or conflicting position identity is inconsistent.
- Account status is `complete`, `confirmed_empty`, `partial` or `unavailable`.
  Only the first two count as covered. A confirmed empty account requires a
  fresh, successful, identity-verified broker snapshot with zero positions.
  A partial response can contain records with caveats. Do a fresh read after
  an inconsistent response. Follow Hermes' review policy for a confirmed
  empty result.
- One response covers up to 500 saved positions, 2,000 candidate allocations
  per account and 1 MiB of JSON. Exceeding a bound returns HTTP 503 with
  `snapshot_too_large`. There is no cursor or pagination in v1. No records are
  dropped to meet a size limit. Invalid or duplicate source identities are
  separately reported in `omittedRecords`.
- HTTP 400 is a malformed query, 401 is a missing or invalid credential, 403 is
  denied scope, 405 is an unsupported method on the endpoint and 503 is
  unavailable retrieval. Relay failures may return 502. These responses have
  null snapshot IDs, false flags and an explicit error code. All responses
  prohibit caching. An error with zero records cannot establish an empty account.

## Positions and plans

- `accountId` is the persistent Trade Tally account UUID. `positionId` is an
  opaque stable ID derived from the account and saved broker instrument
  identity. Trading 212 uses the permanent instrument ticker. eToro saves
  one holding per symbol and instrument class within an account, including
  the sum of remaining lots where applicable. A symbol held in both accounts
  has two different position IDs.
- `openQuantity` is the saved remaining quantity in `quantityUnit`, typically
  shares or asset units. Entry price is the recorded remaining cost divided
  by that quantity. Partial buys or sells affect these fields after the next
  successful broker sync. It is a broker remaining-cost average, with
  `entryPriceBasis` set to `broker_remaining_cost_per_unit`. It is neither a
  particular fill price nor a current quote. Prices use the wallet currency
  for Trading 212 and USD for the eToro USD adapter. Plan prices have their
  own `currency`.
- Quantity is a decimal string using saved source precision, including
  fractional shares. Computed per-unit prices are rounded half up to at most
  12 decimal places. Decimal strings have no exponent or forced zero padding.
  Previously rounded provider data retains its source precision. Parse as
  decimal. Unsupported instruments or unavailable basis return null and a
  reason. Leveraged eToro basis is outside v1.
- Market is a country code where the broker ticker establishes it. US and UK
  Trading 212 listings are supported, including the London suffix. Other
  listings and eToro's missing market metadata can return null. An exchange
  or currency is never inferred from a similarly named listing.
- `positionDataAt` is when the broker position snapshot was saved.
  `planUpdatedAt` is the plan row's update timestamp. `retrievedAt` is when
  Trade Tally assembles the response. All are UTC timestamps with a timezone.
  A fresh request reads the saved broker state without triggering a broker sync.
- `plan` contains a single verified linked plan, or null with an explicit
  reason. If multiple plans have verified open allocations, `plans` contains
  those plans and `plan` stays null. An unlinked holding still appears. An
  account or lot with ambiguous link evidence is returned without that plan.
  A plan referencing any unapproved account is withheld.
- A plan has its ID, revision, update time, recorded playbook name if set,
  account-specific target rows, and saved stop in plan currency. The Planning
  UI's recorded SL invalidation level also appears in `invalidationRules`
  when set. Free-text notes, broker stop orders, and inferred targets or
  discretionary rules are outside v1.

## Redacted response example

```json
{
  "schemaVersion": "1",
  "snapshotId": "10000000-0000-4000-8000-000000000001",
  "snapshotVersion": "10000000-0000-4000-8000-000000000001",
  "retrievedAt": "2026-01-15T14:00:00.000Z",
  "requestedAccounts": ["20000000-0000-4000-8000-000000000001"],
  "coveredAccounts": ["20000000-0000-4000-8000-000000000001"],
  "accountCoverage": [{
    "accountId": "20000000-0000-4000-8000-000000000001",
    "positionDataAt": "2026-01-15T13:55:00.000Z",
    "status": "complete",
    "reason": null,
    "recordCount": 1
  }],
  "recordCount": 1,
  "complete": true,
  "consistent": true,
  "errors": [],
  "omittedRecords": [],
  "positions": [{
    "accountId": "20000000-0000-4000-8000-000000000001",
    "positionId": "redacted",
    "symbol": "SYNTHETIC.L",
    "instrument": "stock",
    "market": "GB",
    "currency": "GBP",
    "openQuantity": "1.23456789",
    "quantityUnit": "shares",
    "entryPrice": "3",
    "entryPriceBasis": "broker_remaining_cost_per_unit",
    "positionDataAt": "2026-01-15T13:55:00.000Z",
    "plan": null,
    "plans": [],
    "missingReasons": { "plan": "no_verified_open_allocation" }
  }]
}
```

## Private deployment and enrollment

1. Resolve the exact approved account UUIDs for the owner in the target
   environment. Verify their broker account identity and that the owner is
   active. Enroll the designated adapter only after the environment and scope
   have been approved.
2. Generate 32 random bytes using a cryptographic generator. Encode as
   lowercase hexadecimal and prefix with `hps_v1_`. Compute SHA-256 over the
   full credential string. Supply the original through the private enrollment
   channel to the Hermes portfolio adapter's credential store. Keep the raw
   token out of command lines, logs and shell history.
3. Place an access-restricted JSON grant outside the repo, with `ownerId`,
   `accountIds`, `tokenSha256`, `maxAgeSeconds` (60 to 604800), and a future
   `expiresAt` UTC timestamp. Set the Trade Tally runtime variable
   `HERMES_PORTFOLIO_GRANT_FILE` to the mounted path. Use a read-only directory
   mount for grant reloads. An unset or unreadable grant fails closed. Revoke
   by removing the grant or rotate by atomically replacing it in that directory.
4. Use `node scripts/hermes-portfolio-relay.cjs <private-config-path>` on
   Windows. The private JSON config contains `bindAddress`, `port`,
   `allowedPeer`, `upstreamPort`, `keyFile` and `certFile`. Bind the private
   VMware adapter's IPv4 only and scope the inbound rule to the VM's reserved
   address and the chosen port. The upstream is always Windows loopback.
   Use a certificate whose IP subject alternative name matches the relay.
   Provision the signing CA separately to the Hermes adapter and keep TLS
   verification on. The relay allows the one snapshot route, strips ambient
   headers and cookies, and never forwards to arbitrary upstreams.
5. From the reserved VM, verify CA trust, route, approved reads, expiry or
   revocation and rejection of other paths before enabling the review job.
   The adapter returns the snapshot privately. Only this contract and
   synthetic evidence belong in the issue tracker.

The disposable database verification runs with
`npm run test:integration -- portfolioIntegration` from `backend` and a
scratch `TEST_DATABASE_URL`. The relay fixture runs with
`node --test tests/hermes-portfolio-relay.fixture.cjs` and
`HERMES_FIXTURE_TLS_DIR` pointing to a disposable loopback certificate and
key outside the repository.
