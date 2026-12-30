# Target backend architecture (proposal)

Status: **proposed 2026-12-30, waiting for the owner.** Agreed scope is in [decisions.md](agents/decisions.md). Prototype, scripts and logs: branch `research/request-transactions`, folder `lab/`.

## The idea

**PostgreSQL is the only place that stores or coordinates anything. A server process can be stopped, replaced or duplicated at any moment.**

Today the server coordinates in its own memory: a write queue, a server lock, an activation fence, permission caches and an event list. That is why only one server can run, why writes are slow, and why an interrupted action can be left half done.

## Target

| Concern | `integrate/backend-modernization` | Target |
| --- | --- | --- |
| Write safety | Queue in memory, one request at a time | One transaction per request. Database lock: exclusive by default, shared for routes proven to only append |
| External calls | Leave the queue, then rejoin | Outside the transaction, before or after it |
| Interrupted action | Can stay half saved (#59) | Rolls back |
| Permissions | Comma list, two JSON settings, a shadow table, 10-second caches | `access_grants` only, no cache |
| Secondary workspaces | Two switches, exclusive server lock, write fence | Always available, protected by the existing primary key |
| Live events | Reach only people connected to the same server | Batched `NOTIFY` after commit, polling as fallback |
| Project documents | Folder on local disk | PostgreSQL, like message attachments |
| Master key | Generated file on disk | Required setting `AIGILE_MASTER_KEY` |
| Scheduled work | Every server runs it | Whoever gets a database lock runs it |
| Backup | JSON export and import, plus `pg_dump` | `pg_dump` only |
| Migrations | 51 files since 1.0 | One 2.1 baseline, then new files |
| Queries | Native SQL, generated types | The same, plus `CHECK` constraints on status columns. No Drizzle |
| Language | JavaScript and TypeScript | TypeScript for new and changed modules. No big conversion |

## Evidence

Measured on an Apple M4, PostgreSQL 18.7 in Docker, 20 people at once. "Lock" is the target design with the permission caches off.

| Test | Queue | Lock |
| --- | --- | --- |
| Changes lost with two servers, of about 192 | 54 to 59 | 0 |
| Write accepted through the other server after access was revoked | for about 10 s | none |
| Messages per second | 198 to 396 | 1,163 to 1,489 |
| Messages per second, database 5 ms away | 13 to 15 | 203 to 212 |
| Cards created per second | 192 | 170 |
| Cards created per second, database 5 ms away | 9.5 | 7.4 |
| Reads per second | 2,212 to 2,644 | 1,888 to 2,158 |
| Stop points that leave a card half created or half moved | 5 of 7 | 0 of 7 |

- **Creating cards does not get faster.** It allocates a number, so it keeps the exclusive lock. A counter row per project should fix that. Not tested.
- **Reads are roughly 15% slower** without the permission caches.
- Live events between two servers: every event arrived, p99 under 15 ms. `NOTIFY` inside the transaction cut commits by more than half, so it is sent after commit in batches.
- A 20 MB document takes 264 ms to save in PostgreSQL and 4 ms on disk.

### Existing server tests on the prototype

286 of 291 passed. The other five:

| Test | Why |
| --- | --- |
| `user-text-i18n-ui-test` | Takes 98 s on both designs and the run allowed 90 s. Passes alone |
| `runtime-deps-test`, `write-turns-test` | Broken by how the prototype is wired in. Both pass on untouched code |
| `workspace-deployment-test` | Tests the activation fence, which this design removes |
| `workspace-admission-test` | Waits for two approvals to be mid-write at once, which the lock prevents. With both sent at once to two servers, it passes 3 of 3 |

Browser tests in `web/e2e` were not run.

### Rejected

- **Serializable isolation with retries.** About 2,000 retries in 5 seconds, and 33 messages per second at 5 ms. It also cannot see data cached in memory. [Others report the same](https://www.nirvanatech.com/blog/investigating-serialization-anomalies-in-postgresql).
- **Transactions without a lock.** They still lost 157 to 160 of 192 changes.
- **Drizzle rewrite.** The [earlier evaluation](https://github.com/cyljacky02/aigile-oss/blob/research/greenfield-data-layer/docs/research/greenfield-data-layer.md) estimated 27 hours of agent time over three years against 11, about 1,300 more lines, and found no past bug it would have prevented. It does catch misspelled status values while typing. `CHECK` constraints stop those on write, but not in a query condition.
- **Redis, a message broker or a job system.** Nothing measured needs one.

### Outside evidence

- [A study of 8 open-source web applications](https://ipads.sjtu.edu.cn/_media/publications/concerto-sigmod22.pdf) found 53 correctness issues in 91 hand-built transactions.
- [DBOS](https://www.dbos.dev/blog/postgres-listen-notify-scalability) batches `NOTIFY` for the same reason. PostgreSQL 19 does not remove the commit lock.
- [GitLab](https://docs.gitlab.com/development/database/migration_squashing/) and [Sentry](https://github.com/getsentry/self-hosted/releases/tag/26.7.0) squash old migrations behind a required version.
- **Against us:** [GitLab advises](https://docs.gitlab.com/development/database/datastore_guidance/) keeping files out of PostgreSQL. We choose one backup and no shared disk instead. Move to object storage when documents pass about 50 GB or backups take too long. The storage interface already allows it.

## What goes away

Lines without blanks:

| Removed | Lines |
| --- | --- |
| Frozen SQLite SQL and import tools | 3,328 |
| Old migrations, replaced by one baseline | 771 |
| JSON backup, restore guards and their two admin pages | 799 |
| Write queue, server lock, activation and fence | 240 |
| Permission comparison | 118 |

The transaction code that replaces the queue was about 100 lines in the prototype.

## Order

1. **2.1.x, last release with SQLite.** Add the missing fix for text with NUL characters to the import tools.
2. **3.0, PostgreSQL only.** Merge the existing branch, remove what is listed in the decisions, replace the write queue with request transactions, start from the 2.1 baseline. Still one server.
3. **3.1, disposable servers.** `access_grants` as the only source, documents in PostgreSQL, events between servers, one scheduler. Then two servers are supported and a container needs no volume.
4. **Continuous.** Split `core.js` by feature when a feature changes. Move routes from the exclusive to the shared lock only with a race test.

Upgrades still stop the old server first: old code must not run on a newer schema.

## Risks

- **A route marked shared by mistake loses updates.** It happened in the prototype: card creation was marked shared, and the existing tests caught it. Exclusive is the default, and each exception needs a race test.
- **A slow external call inside a transaction blocks other writers.** A lint rule or a runtime check must reject it.
- **The prototype is not product code.** It splits the transaction around external calls, so those actions are not fully atomic yet.
- Not tested: managed PostgreSQL, PgBouncer, a copy of a real site, OpenShift.
