# Goodcover v0.1.20 source sync

This records the upgrade **to** 0.1.20. For the current upgrade check **from**
0.1.20 and release QA, see [Upstream updates and CI](README.md#upstream-updates-and-ci).

The source target is upstream `v0.1.20`, commit `ff2f9054af2c72d5f391960db9346dc6bf683f63`, merged
with its ancestry onto Goodcover `master` (`c02c71f0d77410d4f7354a56847d32358bced898`): 360 upstream
commits after `v0.1.19` (`39954e449381e1f77f9bc8a884c8a8ec525e4245`). It is a source candidate:
nothing here has been built, published, or deployed, and no rollout step is approved. Land the sync
with an ancestry-preserving merge commit or fast-forward, never a squash or rebase.

## Code and packaging

| Item                                           | v0.1.19-gc (`c02c71f0`) | This candidate                                 |
| ---------------------------------------------- | ----------------------- | ---------------------------------------------- |
| Services and images                            | core only               | core only                                      |
| Node (`deploy/core/Dockerfile`)                | 24.22.1                 | 24.22.3                                        |
| `hono` override                                | 4.13.16                 | 4.13.18                                        |
| `@hono/node-server` override                   | 2.1.6                   | 2.1.6                                          |
| `@anthropic-ai/claude-agent-sdk` (Claude Code) | 0.3.308 (2.1.308)       | 0.3.308 (2.1.308)                              |
| `cc-session-io`                                | 0.4.0                   | 0.4.0                                          |
| GC4 sandbox image                              | version 4.0             | version 4.0; no upstream microvm-agent changes |

Build only the core image from this source with `GIT_SHA` set, and publish it only to Goodcover
ECR after separate rollout approval. The in-build `npm run audit:prod` must pass.

## What changes in 0.1.20 for GC4

- **Personal scopes keyed by user ID.** Migration `users/v2/0007-personal-scopes-by-user-id` rewrites
  `personal:<alias>` scopes across config, session, cron, and memory tables to `personal:<userId>`,
  creates founding user records for any unmatched legacy personal scopes, and writes a JSON summary
  to `audit_log` under action `personal_scopes_by_user_id`. Machine/sandbox tables keep their
  existing keys.
- **SecretStore abstraction.** Stored credentials, connector tokens, memory-brain tokens, and Slack
  installations now read and write through `SecretStore` (defaulting to the existing encrypted-ref
  backend using `CONNECTOR_SECRET_KEY`, with optional Vault KV v2 support). Pre-upgrade encrypted
  rows decrypt in place without re-entry.
- **Models and Claude/ChatGPT subscriptions.** `gpt-6.2-sol` and `gpt-6.2-astra` remain in the model
  registry. Company Claude subscription turns continue through Claude Code; personal direct Claude
  subscription calls bump the claimed `user-agent` header to `claude-cli/2.1.331`. `completeChatRequest`
  (renamed from `completeBrowserRequest`) wraps runtime usage in `withModelRuntime` so Claude Code
  connections close cleanly. `keychainCompanyChatGPTAuth` adapts to `keychain.updateFiles` returning
  `{ overruled }`.
- **MCP discovery and connectors.** Goodcover's explicit 5,000-tool discovery cap, overflow errors,
  repeated-cursor rejection, 300-second deadline, compact wildcard/sign-in responses, and legacy
  `oauth` mode (including Plain) are retained alongside upstream's shared anonymous listings,
  `organization` auth mode, connector apps, and `toolListings` LRU cache. Failed catalog listings
  now use upstream's `toolListings` cache (evicting failures on retry rather than caching rejections
  for 60 seconds). Disconnected legacy `oauth` discovery drops stale tools rather than retaining
  previous snapshots; remote `McpCallError` failures still keep the previous snapshot.
- **Deployed apps on the QM origin.** Upstream renamed `src/api/routes/deployments.ts` to
  `src/api/routes/apps.ts`; Goodcover's no-sandbox-CSP proxy behavior on `/d/` and
  `/v1/admin/apps/:id/proxy` is preserved.
- **CI and managed Postgres upgrade baseline.** Upstream's selective test runner (`scripts/select-ci.ts`)
  and `full-suite.yml` are merged. The `Core Postgres tests` managed-Postgres upgrade step explicitly
  fetches upstream `v0.1.19` and runs `scripts/check-published-upgrade.sh v0.1.19` so CI tests the
  real `v0.1.19` to `v0.1.20` upgrade path rather than a no-op `v0.1.20` to `v0.1.20` run.
  `notify-deployments` keeps its `github.repository == 'yc-software/qm'` guard.

## Configuration and schema

- No new fork-specific environment variables, flags, settings, or schema changes.
- Upstream adds optional Vault KV v2 SecretStore configuration (`VAULT_ADDR`, auth settings) when
  opted into; default remains Postgres encrypted storage keyed by `CONNECTOR_SECRET_KEY`.
- Upstream migrations include `users/v2/0007-personal-scopes-by-user-id`, session/item backfill and
  ephemeral/bot-work columns, and bot-edited cron/loop-ship safety migrations.

## Database and rollout

Take a verified database backup before rollout, drain active work, run `node src/migrate-main.ts`
once as the schema owner (`schema_admin` or equivalent), and verify the `personal_scopes_by_user_id`
audit log row (`dropped` / `droppedRows` / `unmatched`). Old images cannot run against the migrated
schema; rollback requires restoring the verified backup with the previous images and configuration.

Synthetic local rehearsals passed on isolated Postgres 16 + pgvector:

1. Managed-Postgres baseline upgrade from upstream `v0.1.19` via
   `scripts/check-published-upgrade.sh v0.1.19` (install as superuser, reassign owned to non-superuser
   `schema_admin`, upgrade + idempotent restart).
2. In-place synthetic upgrade from exact Goodcover `master` (`c02c71f0`) seeded with linked users,
   an unlinked legacy personal scope, personal/group sessions with items, enabled and paused crons,
   personal/shared memory, company Claude Code and ChatGPT credentials, personal env + standing
   grant, connector OAuth tokens, broker credential, and legacy `oauth` MCP server, followed by
   managed-login migration, idempotent restart, SecretStore decryption checks, and loopback HTTP
   boot smoke.

Synthetic rehearsals do not qualify production data; repeat on a restored copy or backup-verified
rollout window as authorized by Dan.

## Post-deploy verification

- Confirm `audit_log` entry `personal_scopes_by_user_id` shows expected counts and review any
  `droppedRows` or `unmatched` entries.
- Verify web sign-in, existing personal DM and shared channel sessions, and model selection
  (including `gpt-6.2-sol`, `gpt-6.2-astra`, and company Claude Code turns with `apiKeySource=none`).
- Verify company ChatGPT and Plain legacy `oauth` connector access without credential re-entry.
- Verify scheduled crons (personal and shared) and Slack bot delivery.
