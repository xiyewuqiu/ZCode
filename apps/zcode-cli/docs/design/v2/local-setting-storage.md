# Local Settings Storage

## Goal

ZCode needs a durable local state layer for project-scoped runtime choices, while keeping hand-authored config files declarative. The current users are project permission rulesets and project permission mode. Model selection and reasoning are intentionally not global local settings: configured defaults, App Recent, sparse Session Selection, and Active Model each have their own documented owner.

The table belongs to the complete independent initial database schema. Reopening storage validates its baseline without historical conversion.

## Storage Boundary

The table is named `local_setting` because it stores local mutable state, not source-controlled project config.

```sql
create table local_setting (
  scope text not null,
  scope_id text not null,
  namespace text not null,
  key text not null,
  value text not null,
  schema_version integer not null,
  time_created integer not null,
  time_updated integer not null,
  primary key(scope, scope_id, namespace, key)
);
```

Initial keys:

| Scope     | Scope ID   | Namespace    | Key       | Value                    |
| --------- | ---------- | ------------ | --------- | ------------------------ |
| `project` | project id | `permission` | `ruleset` | `PermissionRuleset` JSON |
| `project` | project id | `permission` | `mode`    | `{ "mode": "build" }`    |

The table is generic, but callers should not read or write arbitrary keys directly. Adapters expose typed methods, and each namespace/key pair gets runtime validation when it becomes part of public behavior.

## Database baseline

The [independent database baseline](../../../../../docs/desktop/local-database-baseline.md) defines initialization and startup failure behavior. Project permission reads and writes use only `local_setting`; there is no legacy permission table, backfill, or fallback reader.

The SQLite adapter owns atomic initialization and structure validation. Bootstrap prepares storage before runtime, provider, model, MCP, TUI, or app-server admission. Unsupported existing databases fail with `schema_mismatch` and preserve the original cause and database path.

Future schema upgrades require their own independent specification when a released database actually needs to change. Upstream migration chains and ledgers are retired.
