import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ErrorCode, McpError, type CallToolResult, type Implementation } from "@modelcontextprotocol/sdk/types.js";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { boundedResponse } from "../util/bytes.ts";
import { reportFailure, swallowAs } from "../util/errors.ts";
import { PrivateNetworkAddressError, publicFetch, type AddressFetch } from "../util/network.ts";
import { trimTrailingSlashes } from "../util/text.ts";

const CATALOG_MAX_TOOLS = 5_000;
const LISTING_TTL_MS = 60_000;
const LISTING_CACHE_MAX = 1_000;
const CALL_TIMEOUT_MS = 300_000;
const OAUTH_DENIALS: ReadonlySet<string> = new Set([
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "invalid_token",
  "insufficient_scope",
  "access_denied",
]);

export class McpCallError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly unsent: boolean;
  readonly answered: boolean;
  readonly warnings: string[];
  constructor(
    message: string,
    detail: {
      status?: number;
      code?: string;
      unsent?: boolean;
      answered?: boolean;
      warnings?: string[];
      cause?: unknown;
    },
  ) {
    super(message, { cause: detail.cause });
    this.status = detail.status;
    this.code = detail.code;
    this.unsent = detail.unsent ?? false;
    this.answered = detail.answered ?? false;
    this.warnings = detail.warnings ?? [];
  }
}

class DeterministicDiscoveryError extends Error {}

export function isDeterministicDiscoveryError(error: unknown): boolean {
  return (
    error instanceof DeterministicDiscoveryError ||
    (error instanceof McpCallError &&
      (error.cause instanceof DeterministicDiscoveryError || error.cause instanceof PrivateNetworkAddressError))
  );
}

export function mcpResultText(result: CallToolResult): string {
  const text = result.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim();
  return text || (result.structuredContent == null ? "" : JSON.stringify(result.structuredContent));
}

export function metaWarnings(result: CallToolResult): string[] {
  const warnings: unknown[] = Array.isArray(result._meta?.warnings) ? result._meta.warnings : [];
  return warnings.map((warning) => `warning: ${JSON.stringify(warning)}`);
}

export interface McpEnvelope {
  code?: string;
  status?: string;
}

export const providerCode = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w.:-]{1,64}$/.test(value) ? value : undefined;

function envelopeOf(value: unknown): McpEnvelope {
  if (!value || typeof value !== "object") return {};
  const { code, status, error } = value as { code?: unknown; status?: unknown; error?: { code?: unknown } };
  const nested = error && typeof error === "object" ? error.code : undefined;
  const found = providerCode(typeof code === "string" ? code : nested);
  return {
    ...(found ? { code: found } : {}),
    ...(typeof status === "string" ? { status } : {}),
  };
}

export const mcpEnvelope = (result: CallToolResult): McpEnvelope => envelopeOf(result.structuredContent);

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorCode(result: CallToolResult): string | undefined {
  return [result.structuredContent, ...result.content.map((c) => (c.type === "text" ? jsonOf(c.text) : undefined))]
    .map((value) => envelopeOf(value).code)
    .find((code) => code !== undefined);
}

function httpStatus(error: unknown): number | undefined {
  if (error instanceof StreamableHTTPError && (error.code ?? 0) > 0) return error.code;
  if (error instanceof UnauthorizedError) return 401;
  if (error instanceof OAuthError && OAUTH_DENIALS.has(error.errorCode)) return 401;
  return undefined;
}

export interface McpRemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpServerText {
  about?: string;
  instructions?: string;
}

export interface McpListing extends McpServerText {
  tools: McpRemoteTool[];
}

function serverText(client: Client): McpServerText {
  const about = client.getServerVersion()?.description?.trim();
  const instructions = client.getInstructions()?.trim();
  return { ...(about ? { about } : {}), ...(instructions ? { instructions } : {}) };
}

interface ToolListing<T> {
  label: string;
  list(): Promise<T>;
}

type ToolListingEntry<T> = { listing: T } | { error: unknown };

export interface ToolListings<T extends object = McpRemoteTool[]> {
  fetch(key: string, options: { allowStale?: boolean; context: ToolListing<T> }): Promise<T | undefined>;
  set(key: string, listing: T, options?: { ttl?: number }): void;
  peek(key: string, options?: { allowStale?: boolean }): T | undefined;
  delete(key: string): boolean;
  clear(): void;
}

export function failedListings(): LRUCache<string, true> {
  return new LRUCache<string, true>({ max: LISTING_CACHE_MAX, ttl: LISTING_TTL_MS });
}

export function toolListings<T extends object = McpRemoteTool[]>(): ToolListings<T> {
  const cache = new LRUCache<string, ToolListingEntry<T>, ToolListing<T>>({
    max: LISTING_CACHE_MAX,
    ttl: LISTING_TTL_MS,
    allowStale: true,
    ignoreFetchAbort: true,
    noDeleteOnFetchRejection: true,
    fetchMethod: async (_key, _stale, { context, options }) => {
      try {
        return { listing: await context.list() };
      } catch (error) {
        if (options.allowStale) reportFailure(context.label, error);
        if (isDeterministicDiscoveryError(error)) return { error };
        throw error;
      }
    },
  });
  return {
    async fetch(key, options) {
      const previous = cache.peek(key, { allowStale: true });
      const allowStale = options.allowStale !== false && !(previous && "error" in previous);
      const entry = await cache.fetch(key, { ...options, allowStale });
      if (entry && "error" in entry) throw entry.error;
      return entry?.listing;
    },
    set: (key, listing, options) => void cache.set(key, { listing }, options),
    peek: (key, options) => {
      const entry = cache.peek(key, options);
      return entry && "listing" in entry ? entry.listing : undefined;
    },
    delete: (key) => cache.delete(key),
    clear: () => cache.clear(),
  };
}

const skillsPageSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: z.object({ name: z.string() }),
      resources: z.union([
        z.literal("dynamic"),
        z.array(z.object({ uri: z.string(), digest: z.string(), size: z.number() })),
      ]),
    }),
  ),
  nextCursor: z.string().optional(),
});

export interface McpSkillEntry {
  uri: string;
  name: string;
  digest: string;
  size: number;
}

export interface McpSkill extends McpSkillEntry {
  text: string;
}

interface McpSkillLimits {
  maxFiles: number;
  maxTotalBytes: number;
}

async function listSkillEntries(client: Client, limits: McpSkillLimits, signal: AbortSignal): Promise<McpSkillEntry[]> {
  const entries: McpSkillEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.request(
      { method: "skills/list", params: cursor === undefined ? {} : { cursor } },
      skillsPageSchema,
      { signal },
    );
    for (const skill of page.skills) {
      const file = Array.isArray(skill.resources) ? skill.resources.find((r) => r.uri === skill.uri) : undefined;
      if (!file)
        throw new Error(`mcp skills/list gave ${skill.uri} no digest for its SKILL.md, so it cannot be verified`);
      entries.push({ uri: skill.uri, name: skill.frontmatter.name, digest: file.digest, size: file.size });
    }
    if (entries.length > limits.maxFiles) throw new Error(`mcp skills/list lists more than ${limits.maxFiles} skills`);
    cursor = page.nextCursor;
  } while (cursor);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes > limits.maxTotalBytes)
    throw new Error(`mcp skills/list lists ${totalBytes} bytes of skills, over ${limits.maxTotalBytes}`);
  return entries;
}

async function readSkillEntries(client: Client, entries: McpSkillEntry[], signal: AbortSignal): Promise<McpSkill[]> {
  const skills: McpSkill[] = [];
  for (const entry of entries) {
    const { contents } = await client.readResource({ uri: entry.uri }, { signal });
    const file = contents.find((content) => content.uri === entry.uri && "text" in content);
    if (!file || !("text" in file)) throw new Error(`mcp resources/read returned no text for ${entry.uri}`);
    if (Buffer.byteLength(file.text, "utf8") !== entry.size)
      throw new Error(`mcp resources/read returned ${entry.uri} at a size other than its listed ${entry.size} bytes`);
    skills.push({ ...entry, text: file.text });
  }
  return skills;
}

export type McpAuth =
  | { mode: "none" }
  | { mode: "bearer"; token: string }
  | { mode: "client-credentials"; clientId: string; clientSecret: string };

export type McpCallResult = CallToolResult & { toolsChanged?: true };

export interface McpClient {
  listTools(opts?: { headers?: Record<string, string>; maxTools?: number; signal?: AbortSignal }): Promise<McpListing>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpCallResult>;
}

export interface McpSkillClient {
  listSkills(limits: McpSkillLimits): Promise<McpSkillEntry[]>;
  readSkills(limits: McpSkillLimits): Promise<McpSkill[]>;
}

function truncatedResponse(response: Response, maxBytes: number): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let remaining = maxBytes;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value.byteLength <= remaining) {
        remaining -= value.byteLength;
        controller.enqueue(value);
        return;
      }
      if (remaining > 0) controller.enqueue(value.subarray(0, remaining));
      remaining = 0;
      void reader.cancel().catch(swallowAs("bounded response cancel", undefined));
      controller.close();
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createMcpClient(opts: {
  url: string;
  auth: McpAuth;
  fetch?: AddressFetch;
  maxResponseBytes?: number;
  checkServer?: (info?: Implementation) => void;
}): McpClient & McpSkillClient {
  let endpoint: URL;
  try {
    const trimmed = trimTrailingSlashes(opts.url);
    endpoint = new URL(new URL(trimmed).pathname === "/" ? `${trimmed}/mcp` : trimmed);
  } catch (cause) {
    throw new DeterministicDiscoveryError(`invalid MCP server URL: ${opts.url}`, { cause });
  }
  const { auth, maxResponseBytes } = opts;
  const fetchFn = opts.fetch ?? publicFetch;
  const authProvider =
    auth.mode === "client-credentials"
      ? new ClientCredentialsProvider({
          clientId: auth.clientId,
          clientSecret: auth.clientSecret,
          expectedIssuer: new URL("/", endpoint).href,
        })
      : undefined;

  async function session<T>(
    op: string,
    work: (client: Client, signal: AbortSignal) => Promise<T>,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
    onToolsChanged?: () => void,
  ): Promise<T> {
    const headers = { ...extraHeaders, ...(auth.mode === "bearer" ? { authorization: `Bearer ${auth.token}` } : {}) };
    const overflow = new AbortController();
    const stop = signal ? AbortSignal.any([signal, overflow.signal]) : overflow.signal;
    let detached = false;
    const transport = new StreamableHTTPClientTransport(endpoint, {
      ...(authProvider ? { authProvider } : {}),
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
      fetch: async (url, init) => {
        const target = new URL(url);
        if (endpoint.protocol === "https:" && target.protocol !== "https:")
          throw new DeterministicDiscoveryError(
            `${endpoint.origin} sent QM to ${target.origin}, and an https server's requests stay on https`,
          );
        const response = await fetchFn(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.any(
            [init?.signal, detached ? AbortSignal.timeout(CALL_TIMEOUT_MS) : stop].filter((s): s is AbortSignal => !!s),
          ),
        });
        if (maxResponseBytes === undefined) return response;
        if (!response.ok) return truncatedResponse(response, maxResponseBytes);
        return boundedResponse(response, maxResponseBytes, () => {
          const error = new DeterministicDiscoveryError(
            `${new URL(url).origin} sent a response larger than ${maxResponseBytes} bytes`,
          );
          overflow.abort(error);
          return error;
        });
      },
    });
    const client = new Client(
      { name: "qm", version: "1.0.0" },
      onToolsChanged
        ? { listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: onToolsChanged } } }
        : undefined,
    );
    let opened = false;
    try {
      await client.connect(transport, { signal: stop });
      opts.checkServer?.(client.getServerVersion());
      opened = true;
      return await work(client, stop);
    } catch (e) {
      const fromOverflow =
        e === overflow.signal.reason ||
        (e instanceof Error && e.name === "AbortError") ||
        (e instanceof McpError && (e.code === ErrorCode.RequestTimeout || e.code === ErrorCode.ConnectionClosed));
      const cause = overflow.signal.aborted && fromOverflow ? overflow.signal.reason : e;
      const status = httpStatus(cause);
      const rpcCode = cause instanceof McpError ? envelopeOf(cause.data).code : undefined;
      throw new McpCallError(`mcp ${op} failed${status ? ` (HTTP ${status})` : ""}`, {
        ...(status ? { status } : {}),
        ...(cause instanceof OAuthError ? { code: cause.errorCode } : {}),
        ...(rpcCode ? { code: rpcCode } : {}),
        ...(opened
          ? {
              answered:
                cause instanceof McpError
                  ? cause.code !== ErrorCode.RequestTimeout && cause.code !== ErrorCode.ConnectionClosed
                  : (status ?? 500) < 500,
            }
          : { unsent: true }),
        cause,
      });
    } finally {
      detached = stop.aborted;
      const end = async () => {
        await transport.terminateSession().catch(swallowAs("mcp: end session", undefined));
        await client.close();
      };
      if (detached) void end().catch(swallowAs("mcp: close", undefined));
      else await end();
    }
  }

  return {
    listTools: (opts) =>
      session(
        "tools/list",
        async (client, signal) => {
          const maxTools = opts?.maxTools ?? CATALOG_MAX_TOOLS;
          const tools: McpRemoteTool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          let bytes = 0;
          do {
            const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
            if (tools.length + page.tools.length > maxTools || cursors.size >= maxTools)
              throw new DeterministicDiscoveryError(
                `MCP tool discovery exceeds ${maxTools} tools or pages; inventory was not loaded`,
              );
            for (const t of page.tools) {
              const tool = {
                name: t.name,
                description: t.description ?? "",
                inputSchema: t.inputSchema,
                ...(t.annotations ? { annotations: t.annotations } : {}),
              };
              if (maxResponseBytes !== undefined) bytes += Buffer.byteLength(JSON.stringify(tool));
              tools.push(tool);
            }
            if (maxResponseBytes !== undefined && bytes > maxResponseBytes)
              throw new DeterministicDiscoveryError(
                `${endpoint.origin} listed tools larger than ${maxResponseBytes} bytes in all`,
              );
            cursor = page.nextCursor;
            if (cursor && cursors.has(cursor))
              throw new DeterministicDiscoveryError("MCP tools/list returned a repeated cursor");
            if (cursor) cursors.add(cursor);
          } while (cursor);
          return { tools, ...serverText(client) };
        },
        opts?.headers,
        opts?.signal
          ? AbortSignal.any([opts.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)])
          : AbortSignal.timeout(CALL_TIMEOUT_MS),
      ),
    listSkills: (limits) => session("skills/list", (client, signal) => listSkillEntries(client, limits, signal)),
    readSkills: (limits) =>
      session("skills/list", async (client, signal) =>
        readSkillEntries(client, await listSkillEntries(client, limits, signal), signal),
      ),
    async callTool(name, args, headers, signal) {
      let toolsChanged = false;
      const result = (await session(
        "tools/call",
        (client, stop) =>
          client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: stop }),
        headers,
        signal,
        () => {
          toolsChanged = true;
        },
      )) as CallToolResult;
      if (result.isError) {
        const code = errorCode(result);
        throw new McpCallError(`mcp tool ${name} error: ${mcpResultText(result) || "(no detail)"}`, {
          ...(code ? { code } : {}),
          answered: true,
          warnings: metaWarnings(result),
        });
      }
      return toolsChanged ? { ...result, toolsChanged: true } : result;
    },
  };
}
