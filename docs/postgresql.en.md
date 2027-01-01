# Database: installation, backup, upgrades

[繁體中文](postgresql.md)

Aigile stores its data in PostgreSQL: members, messages, cards, settings, message attachments and project documents. Only the **generated master key** is in `DATA_DIR/docs/_secrets`. It encrypts things like model keys, so it stays out of the database and needs its own backup.

Up to 3.0, project documents were in `DATA_DIR/docs`. After the upgrade they move into the database by themselves and the old files stay. The log says how many were moved when it is done. Deleting a document also deletes the old file.

- Version: 17 or later, 18 for new installations. CI tests 17 and 18.
- An existing site must have started 2.1.1 once before it moves to 3.0. Older databases are refused and not touched.
- The database needs UTF-8 and ICU. The official images, the official Windows builds and the common cloud services have both.
- `DATABASE_URL` is the only connection setting. It works the same for Docker, a Windows service and a cloud database.
- The first start creates the tables, and later starts apply upgrades. A failed upgrade is rolled back completely, prints the reason and stops.
- Several Aigile servers can share one database. See [Several servers](#several-servers).
- Keep the database on the same machine or in the same data centre. Writes run one after another: with 5 ms added to every round trip, 20 people posting at once each wait almost 2 seconds.


## Docker (database included)

Set `POSTGRES_PASSWORD` and `ADMIN_PASSWORD` in `.env`, then:

```bash
docker compose up -d
```

The database is in the volume `aigile-pg`, documents are in `aigile-data`. The database port is not published.

## Windows (without Docker)

No installer and no internet connection needed. Download the Windows x86-64 zip from the [EDB download page](https://www.enterprisedb.com/download-postgresql-binaries) and extract it to `C:\pgsql`. Keep programs and data in separate folders, so that an update only replaces the programs.

Create the database cluster in PowerShell. `-W` asks for the password of the administrator role `postgres`:

```powershell
C:\pgsql\bin\initdb.exe -D C:\aigile-pgdata -U postgres -W -E UTF8 --locale=C -A scram-sha-256
```

**Start it** in one of two ways:

- Only when needed:

  ```powershell
  C:\pgsql\bin\pg_ctl.exe -D C:\aigile-pgdata -l C:\aigile-pgdata\server.log start
  ```

- As a Windows service that starts with the computer (run as administrator):

  ```powershell
  icacls C:\aigile-pgdata /grant "NT AUTHORITY\NetworkService:(OI)(CI)F" /T
  C:\pgsql\bin\pg_ctl.exe register -N aigile-postgresql -D C:\aigile-pgdata -U "NT AUTHORITY\NetworkService"
  Start-Service aigile-postgresql
  ```

Give Aigile its own role instead of `postgres`:

```powershell
C:\pgsql\bin\psql.exe -h localhost -U postgres -c "CREATE ROLE aigile LOGIN PASSWORD 'your-password'"
C:\pgsql\bin\psql.exe -h localhost -U postgres -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
```

In the Aigile folder, copy `.env.example` to `.env`, fill it in and run `npm start`:

```ini
DATABASE_URL=postgres://aigile:your-password@localhost:5432/aigile
ADMIN_PASSWORD=your-password
```

By default PostgreSQL only listens on this computer, so no firewall rule is needed.

## Linux and macOS (without Docker)

Install PostgreSQL with the system's package manager, then create the role and the database. `.env` is the same as above:

```bash
sudo -u postgres psql -c "CREATE ROLE aigile LOGIN PASSWORD 'your-password'"
sudo -u postgres psql -c "CREATE DATABASE aigile OWNER aigile TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
```

With Homebrew on macOS, replace `sudo -u postgres psql` with `psql postgres`.

## Your own database or a cloud service

Any standard PostgreSQL works, for example Amazon RDS, Google Cloud SQL, Azure, Supabase or Neon. Set `DATABASE_URL` in `.env`. With Docker:

```bash
docker compose -f docker-compose.yml -f docker-compose.external.yml up -d
```

- **Role**: it must own the database, or be allowed to create objects in the schema.
- **Encryption**: add `?sslmode=verify-full` to the URL. If the service uses its own certificate authority, also add `&sslrootcert=<path to the CA file>`.
- **Connection poolers**: use a direct connection or session mode. Transaction mode (PgBouncer, port 6543 on Supabase, `-pooler` hosts on Neon) breaks the server lock.
- **Sharing a database**: `DATABASE_SCHEMA=aigile` puts all tables in that schema and creates it if needed.
- `PG_POOL_MAX`: maximum number of connections, 20 by default. The server uses one more.
- Keep the server close to the database. One request runs a dozen or more queries, so 10 ms of extra latency adds 0.1 to 0.2 seconds.

## Backup and restore

Back up the database, and keep a copy of the master key. `pg_dump` can run while the server is running. With many documents, `--compress=zstd` is several times faster than the default.

Docker:

```bash
docker compose exec -T postgres pg_dump -U aigile -Fc --compress=zstd aigile > aigile.dump
docker compose exec -T aigile tar -C /data -cf - docs > aigile-docs.tar   # the master key; not needed if you set AIGILE_MASTER_KEY
```

Restore into an empty site (new volumes):

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U aigile -d aigile --no-owner --exit-on-error < aigile.dump
docker compose run --rm -T --no-deps aigile tar -C /data -xf - < aigile-docs.tar
docker compose up -d
```

PowerShell on Windows damages binary files passed through `<` and `>`. Use file names instead:

```powershell
C:\pgsql\bin\pg_dump.exe -h localhost -U aigile -Fc -f C:\backup\aigile.dump aigile
C:\pgsql\bin\pg_restore.exe -h localhost -U aigile -d aigile --no-owner --exit-on-error C:\backup\aigile.dump
```

Copy the folder `data\docs` as well: it holds the master key. The program must be the same version as the backup, or newer.

"Download backup" on the admin page is something else: a JSON file for moving to another site, without sign-in data. Use the commands above for regular backups.

## Several servers

Connect them to the same database and put a load balancer in front. Permissions, instant notifications and the schedule work across servers, and project documents are in the database, so no shared folder is needed.

- **Set the same `AIGILE_MASTER_KEY` on every server.** If you had one server and never set it, use the content of `DATA_DIR/docs/_secrets/model-master-key`. A server with a missing or wrong key says why and stops.
- When you upgrade from 3.0, start only the original server first and add the others after the documents have moved.
- Stop all servers before upgrading to a new version.
- Limits on sign-in attempts and requests are counted per server. The attempts that lock an account are counted together.

## Moving to a new major version of PostgreSQL (for example 17 to 18)

For a minor update (18.6 to 18.7), replace the programs or the image. A new major version uses a different data format, so export and import.

**Sites that used `docker-compose.postgres.yml`** have PostgreSQL 17 data. Your usual command keeps working. If you never set `POSTGRES_PASSWORD`, put `aigile` in `.env`. Without that file, version 18 refuses to open the version 17 data and stops; the data is not touched. To move to 18:

```bash
# 1. Stop the server, keep only the database, export
docker compose down
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d --wait postgres
docker compose -f docker-compose.yml -f docker-compose.postgres.yml exec -T postgres pg_dump -U aigile -Fc aigile > aigile-17.dump
docker compose -f docker-compose.yml -f docker-compose.postgres.yml down

# 2. Keep the version 17 data in another volume (docker volume ls shows the project name)
docker volume create <project>_aigile-pg17
docker run --rm -v <project>_aigile-pg:/from -v <project>_aigile-pg17:/to postgres:17-alpine sh -c 'cp -a /from/. /to/ && find /from -mindepth 1 -delete'

# 3. Create a new database with 18, import, start
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U aigile -d aigile --no-owner --exit-on-error < aigile-17.dump
docker compose up -d
```

Delete `aigile-pg17` once everything works.

On Windows and Linux: export with the old `pg_dump`, run the new `initdb` in another folder, and import with the new `pg_restore`. Keep the old folder for a while.

## When something goes wrong

The server prints its messages in Chinese; the English text here describes them.

| Message | What to do |
| --- | --- |
| 要設 DATABASE_URL (`DATABASE_URL` is required) | It is missing from `.env`, or the server was not started with `npm start` |
| 連不上 Postgres (cannot connect) | The database is not running, or the host or port is wrong. The server never falls back to another database |
| password authentication failed | Wrong role or password. Special characters must be URL-encoded in the URL. With Docker the password only applies when the database is first created; changing `.env` later does not change it |
| 請先用 2.1.1 啟動一次 (start 2.1.1 once first) | An earlier version created the database. Start 2.1.1, let it upgrade, then use this version |
| PostgreSQL 16 太舊 (PostgreSQL 16 is too old) | Upgrade the database as described above |
| 資料庫已經套過這版程式沒有的升級 (database is newer than the program) | An old program opened a newer database. Use the newer program again, or restore the backup from before the upgrade |
| 另一個伺服器正在獨占這個資料庫 (another server holds the database) | Another Aigile runs with `PROJECT_CLAIM_WRITES=1`, see [claim-activation.md](claim-activation.md) (Chinese) |
| permission denied for schema public | The role does not own the database. Use `CREATE DATABASE … OWNER aigile` as shown above |
