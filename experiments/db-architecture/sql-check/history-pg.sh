#!/bin/sh
# Prepares the SQL of every version since src/db-pg.js exists on a real PostgreSQL, with that version's own schema, migrations and translator.
#   sh sql-check/history-pg.sh <postgres url> [branch]      from the repository root's experiments/db-architecture folder; about 10 minutes
URL=$1; BRANCH=${2:-HEAD}; TOP=$(git rev-parse --show-toplevel); HERE=$(cd "$(dirname "$0")" && pwd)
FIRST=$(git log --reverse --format=%h "$BRANCH" -- ":/src/db-pg.js" | head -1)
for c in $(git log --format=%h --reverse "$FIRST^..$BRANCH" -- ":/src"); do
  d=$(mktemp -d); git -C "$TOP" archive "$c" src migrations | tar -x -C "$d"; ln -s "$TOP/node_modules" "$d/node_modules"; echo '{"type":"module"}' > "$d/package.json"
  node "$HERE/check-sql.mjs" --root "$d" --pg "$URL" 2>&1 | grep "^PostgreSQL\|preparedOn\|Error" | sed "s/^/$c /"; rm -rf "$d"
done
