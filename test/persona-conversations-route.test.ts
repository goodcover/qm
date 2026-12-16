import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD, type CapabilityClaims } from "../src/auth/capability-token.ts";
import { scopeActor, scopeId } from "../src/types.ts";

const SECRET = "persona-conversations-secret".repeat(2);
const ALICE = "alice@example.test";
const room = scopeId("channel", "C-FEED");
const otherRoom = scopeId("channel", "C-OTHER");
const personal = scopeId("personal", ALICE);
type Page = { conversations: Array<{ id: string }>; next: string | null };

test("persona chat feeds require a live, explicit, actor-owned grant to the exact internal recipient room", async (t) => {
  const built = buildApp(testConfig({ signingSecret: SECRET }));
  const personas = built.app.personas!;
  await built.app.upsertDirectory(
    [ALICE, "U2"].map((principalId) => ({ principalId, displayName: principalId, type: "internal" })),
  );
  await built.principalLinks.link({ principalId: "U1", canonicalId: ALICE, evidence: "test", linkedBy: ALICE });
  await built.identity.refresh(true);
  await built.users.record({ id: ALICE, source: "turn", at: Date.now() });
  const created = await personas.create(ALICE, {
    name: "Records",
    access: [{ scopeId: scopeId("personal", "U2"), role: "read" }],
  });
  const unrelated = await personas.create(ALICE, { name: "Other" });
  assert.ok(created.status === "ok" && unrelated.status === "ok");
  const bot = created.value;
  const otherBot = unrelated.value;
  const syncRoom = (isPrivate = true, members = [ALICE, "U2"], complete = true, isExternal = false) =>
    built.app.upsertChannels(
      [
        { channelId: "C-FEED", name: "feed", isPrivate, isExternal },
        { channelId: "C-OTHER", name: "other", isPrivate: true },
      ],
      [
        ...members.map((principalId) => ({ channelId: "C-FEED", principalId })),
        { channelId: "C-OTHER", principalId: ALICE },
      ],
      Date.now(),
      complete ? ["C-FEED", "C-OTHER"] : ["C-OTHER"],
    );
  await syncRoom();
  const source = await built.sessions.getOrCreateByThread("web:source", "dm", personal, undefined, "web");
  const seed = async (name: string, owner = ALICE, personaId = bot.id, facts = {}) => {
    const thread = `web:${owner}:${name}`;
    const ownerScope = scopeId("personal", owner);
    const s = await built.sessions.getOrCreateByThread(thread, "dm", ownerScope, undefined, "web", facts);
    await built.sessions.append({ sessionId: s.id }, { kind: "UserMessage", text: `hidden-${name}` });
    await built.sessions.addParticipant(s.id, owner);
    await built.sessions.setPersona(s.id, personaId);
    await built.sessions.updateForkProvenance(s.id, {
      forkedFrom: { sessionId: source.id },
      forkBoundarySeq: 0,
      sideChat: { entrySeq: 0, quote: "source", occurrence: 0, expanded: false },
    });
    for (let i = 0; i < 3; i++) {
      await built.sessions.append({ sessionId: s.id }, { kind: "UserMessage", text: `${name}-${i}`, author: owner });
      await built.sessions.append({ sessionId: s.id }, { kind: "AgentMessage", text: `reply-${i}` });
    }
    return s.id;
  };
  const existing = await seed("existing");
  const archived = await seed("archived");
  await built.sessions.updateParticipantView(archived, ALICE, { archived: true });
  const excluded = [
    await seed("other-person", "U2"),
    await seed("other-bot", ALICE, otherBot.id),
    await seed("ephemeral", ALICE, bot.id, { ephemeral: true }),
    await seed("child"),
  ];
  await built.sessions.setParentSession(excluded[3]!, existing);
  const background = await built.sessions.getOrCreateByThread("cron:feed:1", "dm", personal, undefined, "cron");
  await built.sessions.addParticipant(background.id, ALICE);
  await built.sessions.setPersona(background.id, bot.id);
  excluded.push(background.id);
  const server = createServer(built.app, { ...testCore(built), signingSecret: SECRET });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const persona = { id: bot.id, name: bot.name };
  const destination = { type: "slack", target: "C-FEED", audienceScopeId: room, persona };
  const token = (extra: Partial<CapabilityClaims> = {}) =>
    mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: room,
        audienceScopeId: room,
        internalAudience: true,
        personAuthority: true,
        personaId: bot.id,
        members: [ALICE, "U2"].map((id) => ({ id, type: "internal" })),
        destination,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + 60_000,
        ...extra,
      },
      SECRET,
    );
  const call = async (path: string, tok: string, method = "GET", body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "x-agent-capability": tok, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const path = `/v1/personas/${bot.id}/conversations`;
  const access = `/v1/personas/${bot.id}/conversation-access`;
  const cap = await token();
  const enable = (tok = cap, body: unknown = { enabled: true }) => call(access, tok, "PUT", body);
  const page = async (suffix = "") => {
    const res = await call(`${path}${suffix}`, cap);
    assert.equal(res.status, 200);
    return (await res.json()) as Page;
  };
  assert.equal((await call(path, cap)).status, 403);
  assert.equal((await call(`${path}/${existing}`, cap)).status, 403);
  for (const body of [
    {},
    { enabled: "yes" },
    { enabled: true, ownerScopeId: "personal:U2" },
    { enabled: true, granteeScopeId: otherRoom },
    { enabled: true, principalId: "U2" },
  ]) {
    const res = await enable(cap, body);
    assert.equal(res.status, 400, await res.text());
  }
  assert.equal((await enable()).status, 200);
  assert.deepEqual(await built.acl.grantsFor(testTenant, scopeId("personal", ALICE), `persona-chats:${bot.id}`), [
    {
      ref: `persona-chats:${bot.id}`,
      ownerScopeId: scopeId("personal", ALICE),
      granteeScopeId: room,
      permission: "read",
      grantedBy: "U1",
    },
  ]);
  const fresh = await seed("new-after-grant");
  const first = await page("?limit=1&status=active");
  assert.equal(first.conversations.length, 1);
  assert.ok(first.next && first.next.endsWith(`.${first.conversations[0]!.id}`));
  const second = await page(`?limit=1&status=active&before=${encodeURIComponent(first.next)}`);
  assert.deepEqual(
    new Set([...first.conversations, ...second.conversations].map((s) => s.id)),
    new Set([existing, fresh]),
  );
  assert.equal(second.next, null);
  assert.deepEqual(
    (await page("?status=archived")).conversations.map((s) => s.id),
    [archived],
  );
  const own = await token({ scopeId: personal, audienceScopeId: personal, destination: undefined });
  const ordinaryRows = await built.app.listSessionPage(ALICE, { limit: 50, status: "active" });
  assert.deepEqual(ordinaryRows.sessions, []);
  for (const suffix of ["?tailTurns=1", "?tailTurns=20&beforeSeq=5"]) {
    const feed = await call(`${path}/${existing}${suffix}`, cap);
    const ordinary = await call(`/v1/conversations/${existing}${suffix}`, own);
    assert.equal(feed.status, 200);
    assert.equal(ordinary.status, 200);
    assert.deepEqual(await feed.json(), await ordinary.json());
  }
  for (const id of excluded) assert.equal((await call(`${path}/${id}`, cap)).status, 404);
  const ordinaryList = await call("/v1/conversations", cap);
  assert.equal(JSON.stringify(await ordinaryList.json()).includes(existing), false);
  assert.equal((await call(`/v1/conversations/${existing}`, cap)).status, 404);
  assert.equal((await call(`/v1/conversations/${existing}`, cap, "POST", { archived: true })).status, 404);
  const invalid: Partial<CapabilityClaims>[] = [
    { personAuthority: false },
    { botActor: true },
    { actorId: scopeActor(room), botActor: true },
    { personaId: otherBot.id },
    { personaId: undefined },
    { audienceScopeId: otherRoom },
    { destination: { ...destination, audienceScopeId: otherRoom } },
    {
      scopeId: otherRoom,
      audienceScopeId: otherRoom,
      destination: { ...destination, target: "C-OTHER", audienceScopeId: otherRoom },
    },
    { actorId: "U2" },
    { internalAudience: false },
    {
      members: [
        { id: ALICE, type: "internal" },
        { id: "GUEST", type: "guest" },
      ],
    },
  ];
  for (const extra of invalid) {
    const bad = await token(extra);
    for (const target of [path, `${path}/${existing}`])
      assert.equal((await call(target, bad)).status, 403, JSON.stringify(extra));
    if (extra.actorId !== "U2" && extra.scopeId !== otherRoom) assert.equal((await enable(bad)).status, 403);
  }
  const cronCap = await token({ destination: { ...destination, persona: undefined }, origin: "cron", surface: "cron" });
  for (const target of [path, `${path}/${existing}`]) assert.equal((await call(target, cronCap)).status, 200);
  assert.equal((await call(`/v1/personas/${otherBot.id}/conversations`, cap)).status, 403);
  await syncRoom(true, [ALICE, "U2"], false);
  assert.equal((await call(path, cap)).status, 403);
  await syncRoom(false);
  assert.equal((await call(path, cap)).status, 403);
  await syncRoom(true, [ALICE, "U2"], true, true);
  assert.equal((await call(path, cap)).status, 403);
  await syncRoom(true, ["U2"]);
  assert.equal((await call(path, cap)).status, 403);
  await syncRoom();
  assert.equal((await enable(cap, { enabled: false })).status, 200);
  assert.equal((await call(path, cap)).status, 403);
  assert.equal((await call(`${path}/${existing}`, cap)).status, 403);
  assert.equal((await call(`/v1/conversations/${existing}`, own)).status, 200);
  assert.equal((await enable()).status, 200);
  await built.sessions.removeParticipant(existing, ALICE);
  assert.equal((await call(`${path}/${existing}`, cap)).status, 404);
  const removed = await personas.setAccess(ALICE, bot.id, [{ scopeId: scopeId("personal", "U2"), role: "owner" }]);
  assert.equal(removed.status, "ok");
  assert.equal((await call(path, cap)).status, 403);
  await built.identity.deactivate(ALICE);
  assert.equal((await enable()).status, 401);
});
