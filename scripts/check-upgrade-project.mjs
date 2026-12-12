import assert from "node:assert/strict";
import pg from "pg";

const tenantId = "7c798e02-afb9-49f2-9036-857a94737b47";
const ownerId = "864acf0b-aa15-4aa7-b361-a950c2d1ae36";
const memberId = "e581d6d7-2cbd-4b75-bb2c-5fa54d30f77b";
const ownerAlias = "owner@upgrade.example";
const memberAlias = "member@upgrade.example";
const projectId = "6d077f44-6f6b-4cc5-b992-69c89c1a26af";
const projectName = "Synthetic upgrade Project";
const oldScope = `group:web-project-${projectId}`;
const botScope = `persona:${projectId}`;
const sessionId = "upgrade-project-session";
const threadRef = `web:${ownerAlias}:${sessionId}`;
const path = "/synthetic-upgrade-project.txt";
const createdAt = 1_700_000_000_000;

const { DATABASE_URL } = process.env;
assert.ok(DATABASE_URL, "DATABASE_URL must point at the disposable upgrade database");
const client = new pg.Client({ connectionString: DATABASE_URL });

async function seedProject() {
  await client.query("INSERT INTO public.tenants (id) VALUES ($1)", [tenantId]);
  await client.query("SELECT set_config('qm.tenant_id', $1, true)", [tenantId]);
  await client.query("INSERT INTO public.users (id, primary_alias) VALUES ($1, $2), ($3, $4)", [
    ownerId,
    ownerAlias,
    memberId,
    memberAlias,
  ]);
  await client.query(
    `INSERT INTO public.user_links (alias_id, user_id, evidence, created_at)
     VALUES ($1, $2, 'primary', now()), ($3, $4, 'primary', now())`,
    [ownerAlias, ownerId, memberAlias, memberId],
  );
  await client.query("INSERT INTO public.projects (id, json) VALUES ($1, $2)", [
    projectId,
    {
      id: projectId,
      orgId: "default-org",
      name: projectName,
      ownerId: ownerAlias,
      memberIds: [ownerAlias, memberAlias],
      createdAt,
      updatedAt: createdAt,
    },
  ]);
  await client.query(
    `INSERT INTO public.sessions (id, type, scope_id, thread_ref, created_at, surface)
     VALUES ($1, 'group', $2, $3, $4, 'web')`,
    [sessionId, oldScope, threadRef, createdAt],
  );
  await client.query(
    `INSERT INTO public.acl_grants (owner_scope_id, path, grantee_scope_id, permission, granted_by)
     VALUES ($1, $2, $3, 'read', $4)`,
    [oldScope, path, `personal:${memberId}`, `system:${oldScope}`],
  );
}

async function assertRows(label, sql, args, expected) {
  const { rows } = await client.query(sql, [tenantId, ...args]);
  assert.deepEqual(rows, expected, `[upgrade-check] ${label}`);
}

async function checkProject() {
  await client.query("SELECT set_config('qm.tenant_id', $1, true)", [tenantId]);
  await assertRows(
    "Project maps to a new Bot",
    `
    SELECT m.action, m.bot_id, p.name, p.created_by
    FROM public.project_bot_map m JOIN public.personas p ON p.tenant_id = m.tenant_id AND p.id = m.bot_id
    WHERE m.tenant_id = $1 AND m.project_id = $2`,
    [projectId],
    [{ action: "create", bot_id: projectId, name: projectName, created_by: ownerId }],
  );
  await assertRows(
    "old Project is retired",
    `SELECT id FROM public.projects WHERE tenant_id = $1 AND id = $2`,
    [projectId],
    [],
  );
  await assertRows(
    "web session is attached to the new Bot",
    `
    SELECT type, scope_id, thread_ref, persona_id FROM public.sessions WHERE tenant_id = $1 AND id = $2`,
    [sessionId],
    [{ type: "group", scope_id: `group:${threadRef}`, thread_ref: threadRef, persona_id: projectId }],
  );
  await assertRows(
    "Bot preserves owner and member access",
    `
    SELECT grantee_scope_id, role FROM public.persona_access
    WHERE tenant_id = $1 AND persona_id = $2 ORDER BY role`,
    [projectId],
    [
      { grantee_scope_id: `personal:${ownerId}`, role: "owner" },
      { grantee_scope_id: `personal:${memberId}`, role: "write" },
    ],
  );
  await assertRows(
    "file ACL is moved without changing its permission or audience",
    `
    SELECT owner_scope_id, grantee_scope_id, permission, granted_by FROM public.acl_grants
    WHERE tenant_id = $1 AND path = $2`,
    [path],
    [
      {
        owner_scope_id: botScope,
        grantee_scope_id: `personal:${memberId}`,
        permission: "read",
        granted_by: `system:${botScope}`,
      },
    ],
  );
}

const mode = process.argv[2];
assert.ok(mode === "seed" || mode === "check", "expected seed or check");
await client.connect();
try {
  await client.query(mode === "seed" ? "BEGIN" : "BEGIN READ ONLY");
  await (mode === "seed" ? seedProject() : checkProject());
  await client.query("COMMIT");
  console.log(
    `[upgrade-check] ${mode === "seed" ? "seeded Project fixture" : "verified Project, session and grant migration"}`,
  );
} finally {
  await client.end();
}
