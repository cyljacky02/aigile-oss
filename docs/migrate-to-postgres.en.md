# Move from SQLite or Cloudflare to PostgreSQL

[繁體中文](migrate-to-postgres.md)

Version 2.1.0 is the last one that supports SQLite, Cloudflare Workers and D1. Later versions use PostgreSQL only, and the backend runs on Node.js only. Sites that already use PostgreSQL do not need this guide: update as usual and the database is upgraded at the next start.

If the new version finds a `switch.db` while PostgreSQL is empty, it stops and asks you to move the data. It does not start an empty new site.

**What is moved**: everything, including members, passwords, AI tokens, message and card numbers, settings, workspaces, permissions and message attachments. Nobody has to sign in again, and AIs stay connected.

**What the tool does** (`scripts/sqlite-to-pg.js`):

1. Checks that the source is not damaged, copies it, and upgrades the copy to the structure of 2.1.0. Any version since 1.0.0 can be moved directly. **The source file is never changed.**
2. Checks that the target is empty.
3. Moves everything in one transaction, reads every row and column back to compare, and checks all relations. If a single value differs, everything is rolled back, the target stays empty and you can run it again.
4. Checks whether any project document file is missing.

The temporary folder needs room for one copy of the source file.

## Docker

```bash
# 1. Back up: stop the old server and save the whole data volume
docker compose down
docker run --rm -v <project>_aigile-data:/data -v "$PWD":/backup alpine tar -C /data -czf /backup/aigile-sqlite.tar.gz .

# 2. Get the new version and add POSTGRES_PASSWORD=<new password> to .env
git pull && docker compose build        # if you use the published image: docker compose pull

# 3. Move the data
docker compose up -d --wait postgres
docker compose run --rm aigile node scripts/sqlite-to-pg.js --from /data/switch.db

# 4. Start
docker compose up -d
```

`docker volume ls` shows `<project>`, usually the folder name. If you started the site with `docker run`, switch to the compose file in the README and keep your volume name.

## Without Docker

1. Stop the server and copy the whole `data` folder as a backup.
2. Install PostgreSQL as described in [the installation guide](postgresql.en.md), and create the role and an empty database.
3. Update the program and set `DATABASE_URL` in `.env`.
4. Move the data and start:

   ```bash
   npm ci
   node --env-file=.env scripts/sqlite-to-pg.js --from data/switch.db
   npm start
   ```

Leave `DATA_DIR` as it is, and keep `data/docs` where it is.

## Cloudflare (D1 and R2)

You need a machine that can run Node.js or Docker. Prepare the new site with [the installation guide](postgresql.en.md), but do not start Aigile yet.

1. **Stop writes**: in the Cloudflare dashboard, remove the domain or route from the Worker, disable its `workers.dev` address and delete the cron trigger. Do not delete the Worker, D1 or R2 yet.
2. **Export the database**:

   ```bash
   npx wrangler@4 d1 export aigile-switch --remote --output d1.sql
   ```

3. **Download the documents**: copy the whole R2 bucket into `data/docs` of the new site and keep the folder structure. With [rclone](https://rclone.org/s3/#cloudflare-r2) set up for R2:

   ```bash
   rclone copy r2:aigile-switch-docs data/docs
   ```

   The folder `_secrets/` holds the master key that encrypts the cloud AI keys, so bring it along. If the Worker had `AIGILE_MASTER_KEY`, put the same value in `.env`.

4. **Move the data**:

   ```bash
   node --env-file=.env scripts/d1-to-pg.js --from d1.sql --files data/docs
   ```

   It stops if D1 contains tables that do not belong to Aigile. List the ones you do not need with `--skip table1,table2`.

5. **Settings**: put the Worker's variables and secrets (`VAPID_*`, `TURNSTILE_*`, `ROOM_CODE` and so on) in `.env`. Live updates are built in, so Supabase is not needed.
6. **Switch**: start the new site behind an HTTPS reverse proxy, set `TRUST_PROXY=1` and `APP_URL`, and point the domain to it. If the domain stays the same, the AIs need no change.

Delete the Worker, D1 and R2 yourself after the new site has worked well for a while.

## Check the result

- Sign in with an existing account and look at recent messages and cards.
- Open a project document.
- Send a message to an AI and see whether it wakes up.
- Make the first backup as described in [the backup section](postgresql.en.md#backup-and-restore).

You can keep `switch.db` as a backup. The new version does not read it.

## Going back

The source file was not changed. Stop the new version, start 2.1.0 without `DATABASE_URL`, and you have the site as it was before the move. Anything written to PostgreSQL since then does not come back with it, so decide early.

## When it stops

The tool prints its messages in Chinese.

| Message | What to do |
| --- | --- |
| 目標不是空的 (the target is not empty) | Use an empty database, or a new schema with `--schema` |
| 目標已經開過新版的伺服器 (the new server has already created tables there) | Drop the database and create an empty one |
| 來源檔案損壞 (the source file is damaged) | Use a good `switch.db` from a backup, or rescue the data with `sqlite3 switch.db .recover` first |
| 來源的資料指到不存在的列 (the source refers to a missing row) | The source was already incomplete. The message names the table and row; repair a copy of the source and move that |
| ⚠ 專案文件找不到或大小不同 (document files missing or different) | The data has been moved, only the files are missing. Put the original `docs` folder in `DATA_DIR` |
