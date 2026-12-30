# Target backend architecture (proposal)

Status: **approved by the owner on 2026-12-30.** Agreed scope is in [decisions.md](agents/decisions.md). First prototype, scripts and logs: branch `research/request-transactions`, folder `lab/`.

## The idea

**PostgreSQL is the only place that stores or coordinates anything. A server process can be stopped, replaced or duplicated at any moment.**

Today the server coordinates in its own memory: a write queue, a server lock, an activation fence, permission caches and an event list. That is why only one server can run, why writes are slow, and why an interrupted action can be left half done.

## Target

| Concern | `integrate/backend-modernization` | Target |
| --- | --- | --- |
| Write safety | Queue in memory, one request at a time | One transaction per request, behind one database lock. One request writes at a time, on any number of servers |
| External calls | Leave the queue, then rejoin | Outside the transaction, before or after it |
| Interrupted action | Can stay half saved (#59) | Rolls back |
| Permissions | Comma list, two JSON settings, a shadow table, 10-second caches | `access_grants` only, no cache |
| Secondary workspaces | Two switches, exclusive server lock, write fence | Always available, protected by the existing primary key |
| Live events | Reach only people connected to the same server | Batched `NOTIFY` after commit, polling as fallback |
| Project documents | Folder on local disk | PostgreSQL, like message attachments |
| Master key | Generated file on disk | Required setting `AIGILE_MASTER_KEY` |
| Scheduled work | Every server runs it | Whoever gets a database lock runs it |
| Backup | JSON export and import, plus `pg_dump` | `pg_dump` only |
| Migrations | 51 files since 1.0 | One 2.1.1 baseline, then new files |
| Queries | Native SQL, generated types | The same, plus `CHECK` constraints on status columns. No Drizzle |
| Language | JavaScript and TypeScript | TypeScript for new and changed modules. No big conversion |

## Evidence

Apple M4, PostgreSQL 18.7 in Docker, 20 people at once.

| Test | Queue in memory | Request transactions |
| --- | --- | --- |
| Changes lost with two servers, of about 192 | 54 to 59 | 0 |
| Stop points that leave a card half created or half moved | 5 of 7 | 0 of 7 |
| Messages per second | 198 to 396 | 247 to 298 |
| Messages per second, database 5 ms away | 13 to 15 | 12 |
| Cards created per second | 192 | 182 to 186 |

- **It is not faster than the queue.** An earlier version of this page claimed three to five times more messages per second. That used a shared lock for posting. With it, messages commit out of order, and a client that follows the cursor never sees some of them: 57 to 128 per run. Ordering the commits again removed almost all of the gain. So there is one exclusive lock and no list of exceptions.
- **The same test found a bug in every released version.** While others were posting, the cursor skipped about a quarter of the messages for people who only see some projects. Fixed: the server asks for the newest number before it reads the messages.
- Keep the database close: every query of a writing request happens while it holds the lock. Fewer queries per request is the way to make writing faster.
- Live events between two servers: every event arrived, p99 under 15 ms. `NOTIFY` inside the transaction cut commits by more than half, so it will be sent after commit in batches.
- Without the permission caches, a revoked user cannot write through another server (about 10 s with them). Reads get roughly 15% slower. Planned for 3.1.
- A 20 MB document takes 264 ms to save in PostgreSQL and 4 ms on disk.

### Rejected

- **A shared lock for requests that only append.** See above: readers lose messages.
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
| Server lock, activation and fence | 180 |
| Permission comparison | 118 |

The request transactions replace the write queue with a file about twice its size.

## Order

1. **3.0, PostgreSQL only.** Merge the existing branch, remove what is listed in the decisions, replace the write queue with request transactions, start from the 2.1.1 baseline. Still one server.
2. **3.1, disposable servers.** `access_grants` as the only source, documents in PostgreSQL, events between servers, one scheduler. Then two servers are supported and a container needs no volume.
3. **Continuous.** Split `core.js` by feature when a feature changes.

Upgrades still stop the old server first: old code must not run on a newer schema.

## Risks

- **A slow external call inside a transaction blocks other writers.** PostgreSQL ends a transaction that idles for 30 seconds.
- Actions that wait for an external service commit before the call and continue afterwards, so they are atomic in two halves, not as a whole.
- Not tested: managed PostgreSQL, PgBouncer, a copy of a real site, OpenShift.
