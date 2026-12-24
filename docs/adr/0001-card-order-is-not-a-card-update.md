# Card order is not a card update

Reordering a card changes only `board_order` and `board_moved_at`. It leaves `updated_at`, `version` and the card log alone. `updated_at` drives the stale-card hint, activity filters and suggestion expiry, and `version` guards edits, so counting a drag as an update would reset stale hints and make other people's edits fail with a conflict. The cost is that incremental sync, whose cursor is `updated_at`, has to look for `board_moved_at` separately and return those cards as extras.

`board_order` is an integer time in microseconds, shared by the whole project. A card that enters a column takes the current time, so it lands on top without reading the other cards. A manual placement takes the midpoint of its two neighbours, and the project is respaced when no midpoint is left.
