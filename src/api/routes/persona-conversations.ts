import { encodeRef, personaChatsRef } from "../../acl/resource-ref.ts";
import { scopeAuthorizationClaims } from "../../auth/capability-token.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { selfReadAudience } from "../../auth/self-read-audience.ts";
import { samePerson } from "../../directory/person.ts";
import { compactItem } from "../../sessions/items.ts";
import { isPersonaConversation } from "../../sessions/session-rows.ts";
import { isSystemActor, personalScope } from "../../types.ts";
import { sendJson } from "../http.ts";
import { audit, isObj } from "./shared.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { agentConversation, AGENT_TRANSCRIPT_KINDS, parseSessionCursor, transcriptWindow } from "./surface.ts";

async function feedContext(ctx: ApiCtx, requirePersona = true) {
  const cap = ctx.capability;
  if (!cap || !carriesPersonAuthority(cap) || cap.botActor || isSystemActor(cap.actorId)) {
    sendJson(ctx.res, 403, { error: "person_authority_required" });
    return null;
  }
  const audienceScope = cap.audienceScopeId ?? cap.destination?.audienceScopeId;
  if (
    audienceScope !== cap.scopeId ||
    (cap.destination?.audienceScopeId !== undefined && cap.destination.audienceScopeId !== audienceScope) ||
    !(await ctx.app.authorizesCapabilityScope(scopeAuthorizationClaims(cap)))
  ) {
    sendJson(ctx.res, 403, { error: "invalid_feed_audience" });
    return null;
  }
  const ownPrivate = selfReadAudience(cap, cap.actorId).inOwnPrivate;
  if (!ownPrivate) {
    const room = await ctx.app.roomAudience(cap);
    if (
      !room.internalRoom ||
      room.publicRoom ||
      !room.members.length ||
      !(await ctx.app.isCurrentSharedScopeMember(cap.actorId, cap.scopeId))
    ) {
      sendJson(ctx.res, 403, { error: "internal_feed_audience_required" });
      return null;
    }
  }
  if (!ctx.deps.identity.isInternal(ctx.deps.identity.classify(cap.actorId))) {
    sendJson(ctx.res, 403, { error: "inactive_feed_owner" });
    return null;
  }
  const personaId = ctx.params.id!;
  if (
    requirePersona &&
    (cap.destination?.persona?.id !== personaId || !(await ctx.app.personas?.role(cap.actorId, personaId, cap.scopeId)))
  ) {
    sendJson(ctx.res, 403, { error: "active_persona_required" });
    return null;
  }
  return {
    actorId: cap.actorId,
    ownerScopeId: personalScope(cap.actorId),
    granteeScopeId: cap.scopeId,
    ref: encodeRef(personaChatsRef(personaId)),
    personaId,
  };
}

async function authorizedFeed(ctx: ApiCtx) {
  const feed = await feedContext(ctx);
  if (!feed) return null;
  const grants = await ctx.deps.acl.grantsFor(tenantOf(ctx), feed.ownerScopeId, feed.ref);
  if (
    !grants.some(
      (g) =>
        g.granteeScopeId === feed.granteeScopeId && g.permission === "read" && samePerson(g.grantedBy, feed.actorId),
    )
  ) {
    sendJson(ctx.res, 403, { error: "conversation_feed_not_shared" });
    return null;
  }
  return feed;
}

async function setConversationAccess(ctx: ApiCtx) {
  const body = ctx.body;
  if (!isObj(body) || typeof body.enabled !== "boolean" || Object.keys(body).some((key) => key !== "enabled")) {
    return sendJson(ctx.res, 400, { error: "enabled_boolean_required" });
  }
  const feed = await feedContext(ctx, body.enabled);
  if (!feed) return;
  const tenant = tenantOf(ctx);
  if (body.enabled) {
    await ctx.deps.acl.grant(tenant, {
      ownerScopeId: feed.ownerScopeId,
      ref: feed.ref,
      granteeScopeId: feed.granteeScopeId,
      permission: "read",
      grantedBy: feed.actorId,
    });
  } else {
    await ctx.deps.acl.revoke(tenant, feed.ownerScopeId, feed.ref, feed.granteeScopeId, feed.actorId);
  }
  audit(ctx, {
    principalId: feed.actorId,
    action: body.enabled ? "persona.conversations.share" : "persona.conversations.revoke",
    resource: feed.ref,
    scopeLabel: feed.ownerScopeId,
    detail: feed.granteeScopeId,
  });
  return sendJson(ctx.res, 200, {
    enabled: body.enabled,
    ownerScopeId: feed.ownerScopeId,
    personaId: feed.personaId,
    audienceScopeId: feed.granteeScopeId,
  });
}

async function listPersonaConversations(ctx: ApiCtx) {
  const feed = await authorizedFeed(ctx);
  if (!feed) return;
  const limit = Number(ctx.url.searchParams.get("limit") ?? "50");
  const before = parseSessionCursor(ctx.url.searchParams.get("before"));
  const status = ctx.url.searchParams.get("status") ?? "active";
  if (!Number.isInteger(limit) || limit < 1 || before === null || (status !== "active" && status !== "archived")) {
    return sendJson(ctx.res, 400, { error: "invalid_conversation_page" });
  }
  const page = await ctx.app.listPersonaConversations(feed.actorId, feed.personaId, {
    limit,
    archived: status === "archived",
    ...(before ? { before } : {}),
  });
  return sendJson(ctx.res, 200, {
    conversations: page.sessions.map(agentConversation),
    next: page.next ? `${page.next.activity}.${page.next.id}` : null,
  });
}

async function getPersonaConversation(ctx: ApiCtx) {
  const feed = await authorizedFeed(ctx);
  if (!feed) return;
  if (ctx.url.searchParams.has("sinceSeq")) return sendJson(ctx.res, 400, { error: "use_tailTurns_and_beforeSeq" });
  const window = transcriptWindow(ctx.url, 20);
  if (!window) return sendJson(ctx.res, 400, { error: "invalid_transcript_window" });
  const sessionId = ctx.params.sessionId!;
  const row = await ctx.app.sessionRow(feed.actorId, { id: sessionId });
  if (!row || !isPersonaConversation(row, feed.personaId)) return sendJson(ctx.res, 404, { error: "not_found" });
  const found = await ctx.app.getSessionForViewer(sessionId, { actorId: feed.actorId }, window);
  if (!found || !isPersonaConversation(found.session, feed.personaId))
    return sendJson(ctx.res, 404, { error: "not_found" });
  return sendJson(ctx.res, 200, {
    session: agentConversation(found.session),
    items: found.items.filter((item) => AGENT_TRANSCRIPT_KINDS.has(item.kind)).map(compactItem),
    ...(found.earlierItems ? { earlierItems: found.earlierItems } : {}),
  });
}

export const personaConversationRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "PUT",
    path: "/v1/personas/:id/conversation-access",
    auth: "either",
    actor: "person",
    handle: setConversationAccess,
  },
  {
    method: "GET",
    path: "/v1/personas/:id/conversations",
    auth: "either",
    actor: "person",
    handle: listPersonaConversations,
  },
  {
    method: "GET",
    path: "/v1/personas/:id/conversations/:sessionId",
    auth: "either",
    actor: "person",
    handle: getPersonaConversation,
  },
];
