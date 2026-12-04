# Database Changelog

> Every change to [schema.sql](schema.sql) is logged here with date/time, what
> changed, and why. Each change should map to a versioned %%MIGRATION_TOOL%%
> migration. Newest at the top.

---

| Date | Time (%%TIMEZONE%%) | Version | Change | Tables affected | Why | Migration ref |
|------|---------------------|---------|--------|-----------------|-----|---------------|
| %%SCAFFOLD_DATE%% | 00:00 | v1 (initial) | Initial schema: baseline tables + constraints | (all) | Seed schema for the first build slice | first %%MIGRATION_TOOL%% migration |

---

## Notes / decisions
- **Conventions:** %%DB_CONVENTIONS%%.
- **Extensions:** enable %%DB_EXTENSIONS%%.
- **Engine:** %%DB_ENGINE%% %%POSTGRES_VERSION%%.

## How to add a change
1. Edit `schema.sql`.
2. Add a row above (newest on top) with date/time, a version bump, what + why.
3. Create the matching %%MIGRATION_TOOL%% migration file and put its name in the "Migration ref" column.
