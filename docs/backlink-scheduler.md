# Unattended backlink jobs

From marketing-engine, install and build as described in the README. Start with
`BACKLINK_SCHEDULER=1 BACKLINK_MODE=test npm start`. The scheduler defaults to off.
The cloud startup instructions use disposable keys and a fresh database each launch.
For persistent operation use a dedicated database volume, stable credential key and
API key, and one supervised engine replica. Never share the database with the live
TenderHub website. SQL.js holds the working image in memory. Two writers can overwrite
each other's work. The Kubernetes deployment already uses one replica and Recreate.
Deploy a rebuilt image before enabling scheduling. Keep the engine behind private
ingress. Keep test and live databases separate.

## Cadence and limits

The engine polls once per minute. Each job runs on first startup and stores its
next deadline in the database. Independent jobs can overlap. A newly queued item
can wait until the next worker pass. Failed jobs back off from one minute up to
the smaller of 256 minutes and their usual interval.

| Interval | Work |
| --- | --- |
| 5 minutes | Database health query |
| 15 minutes | Up to 10 API and 5 browser publications, including safe retries |
| 3 hours | Recheck up to 200 oldest due links |
| 24 hours | CSV discovery, generation, database snapshot and status counts |
| 7 days | Reevaluate enabled sites against the eligibility rules |

Set BACKLINK_FEED to a trusted local CSV with the bundled data/backlink-opportunities.csv
headers. New domains enter disabled. Refreshing the feed never edits existing sites.
This feed is the only discovery source. Permissions must be established independently.

Before enabling a site, confirm its terms, configure a supported publisher and
credentials, and probe the site. Automatic eligibility requires an active account,
clear challenge status, HTTPS, confirmed automation, requires_approval=false,
explicit backlink acceptance, free access, Sri Lankan eligibility, A/B priority
and at least medium relevance. These are metadata filters. They cannot establish
domain reputation. Manual sites are excluded. Generation uses local variants and
existing similarity checks. Configure tender_promo for tender posters.
BACKLINK_DAILY_LIMIT defaults to 5 and accepts 0–50. Existing content created
today counts toward the UTC limit. Zero pauses generation only. This is a volume
limit, with no metering of provider bills or infrastructure costs.

Only scheduler-owned jobs in the configured mode are processed automatically.
An existing live publication or unresolved attempt blocks further generation
for that site. Review lost links, ambiguous submissions and changed forms before
any resubmission. Test mode can make authenticated preflight requests. Live
publishing requires BACKLINK_MODE=live and the normal network and site checks.

## Operations

Use the x-marketing-key header under /api/v1/backlinks. GET /scheduler returns
heartbeat, active jobs, failures and deadlines in Unix milliseconds. GET /activity
includes job results. POST /scheduler/stop creates a persistent DATABASE_PATH.stop
marker. POST /scheduler/resume removes it. Stop prevents new worker claims and
scheduled passes. It cannot undo or interrupt a submission already in flight.
The independent social campaign services are outside this switch.

Seven daily snapshots are retained beside the database in DATABASE_PATH.backups.
Restrict access and replicate them off the volume for disaster recovery. To restore,
stop the engine, preserve the original file, verify a snapshot with SQLite
PRAGMA quick_check, copy it to DATABASE_PATH with owner-only access, then start
with the stop marker present. Reconcile external submissions since the snapshot
before resuming. The credential key and poster files require separate backups.
