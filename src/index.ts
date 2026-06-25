#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebClient } from "@slack/web-api";
import { z } from "zod";

// FAIL FAST: this server is useless without a token, and a silent no-op would
// hide a misconfiguration. All logging goes to stderr — stdout is the JSON-RPC
// channel and must never carry anything else.
const botToken = process.env.SLACK_BOT_TOKEN;
if (!botToken) {
  console.error(
    "FATAL: SLACK_BOT_TOKEN is not set. This read-only Slack MCP server requires a bot token (xoxb-...). See .env.example.",
  );
  process.exit(1);
}

const userToken = process.env.SLACK_USER_TOKEN; // optional — only for search.messages
const bot = new WebClient(botToken);
const searchClient = userToken ? new WebClient(userToken) : null;

const server = new McpServer({ name: "slack-readonly", version: "0.1.0" });

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "data" in e) {
    const data = (e as { data?: { error?: string } }).data;
    if (data?.error) return `Slack API error: ${data.error}`;
  }
  return e instanceof Error ? e.message : String(e);
}

// Slack message objects are large and noisy (blocks, edited markers, client
// metadata). Project to the fields a reader actually needs.
function simplifyMessage(m: Record<string, unknown>) {
  return {
    ts: m.ts,
    thread_ts: m.thread_ts,
    user: m.user ?? m.bot_id,
    subtype: m.subtype,
    text: m.text,
    reply_count: m.reply_count,
    reactions: Array.isArray(m.reactions)
      ? (m.reactions as { name?: string; count?: number }[]).map((r) => ({ name: r.name, count: r.count }))
      : undefined,
  };
}

server.tool(
  "slack_list_channels",
  "List Slack channels the bot can see (read-only). Returns each channel's id, name, topic, and member count. Use the returned id with slack_channel_history — most other tools take an id (C0123ABCD), not a name.",
  {
    types: z
      .string()
      .optional()
      .describe("Comma-separated channel types: public_channel, private_channel, mpim, im. Default public_channel."),
    limit: z.number().int().min(1).max(200).optional().describe("Max channels to return (default 100)."),
    cursor: z.string().optional().describe("Pagination cursor from a previous response's next_cursor."),
  },
  async ({ types, limit, cursor }): Promise<ToolResult> => {
    try {
      const res = await bot.conversations.list({
        types: types ?? "public_channel",
        limit: limit ?? 100,
        cursor,
        exclude_archived: true,
      });
      const channels = (res.channels ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        is_private: c.is_private,
        is_archived: c.is_archived,
        num_members: c.num_members,
        topic: c.topic?.value,
        purpose: c.purpose?.value,
      }));
      return ok({ channels, next_cursor: res.response_metadata?.next_cursor || null });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_channel_history",
  "Read recent messages from a Slack channel (read-only). Provide the channel id (e.g. C0123ABCD), not the name — resolve names via slack_list_channels first.",
  {
    channel: z.string().describe("Channel id, e.g. C0123ABCD."),
    limit: z.number().int().min(1).max(200).optional().describe("Number of messages (default 30)."),
    oldest: z.string().optional().describe("Only messages at or after this Unix ts, e.g. 1700000000.000000."),
    latest: z.string().optional().describe("Only messages at or before this Unix ts."),
    cursor: z.string().optional().describe("Pagination cursor from a previous response."),
  },
  async ({ channel, limit, oldest, latest, cursor }): Promise<ToolResult> => {
    try {
      const res = await bot.conversations.history({
        channel,
        limit: limit ?? 30,
        oldest,
        latest,
        cursor,
      });
      const messages = (res.messages ?? []).map((m) => simplifyMessage(m as Record<string, unknown>));
      return ok({
        messages,
        has_more: res.has_more ?? false,
        next_cursor: res.response_metadata?.next_cursor || null,
      });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_thread_replies",
  "Read all replies in a Slack thread (read-only). Provide the channel id and the parent message's ts (thread_ts).",
  {
    channel: z.string().describe("Channel id, e.g. C0123ABCD."),
    ts: z.string().describe("Thread parent ts, e.g. 1700000000.000100."),
    limit: z.number().int().min(1).max(200).optional().describe("Max replies to return (default 50)."),
    cursor: z.string().optional().describe("Pagination cursor from a previous response."),
  },
  async ({ channel, ts, limit, cursor }): Promise<ToolResult> => {
    try {
      const res = await bot.conversations.replies({ channel, ts, limit: limit ?? 50, cursor });
      const messages = (res.messages ?? []).map((m) => simplifyMessage(m as Record<string, unknown>));
      return ok({
        messages,
        has_more: res.has_more ?? false,
        next_cursor: res.response_metadata?.next_cursor || null,
      });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_conversations_info",
  "Get metadata for a single Slack channel by id (read-only): name, topic, purpose, member count, archived state.",
  {
    channel: z.string().describe("Channel id, e.g. C0123ABCD."),
  },
  async ({ channel }): Promise<ToolResult> => {
    try {
      const res = await bot.conversations.info({ channel });
      const c = res.channel as Record<string, any> | undefined;
      if (!c) return fail("No channel returned.");
      return ok({
        id: c.id,
        name: c.name,
        is_private: c.is_private,
        is_archived: c.is_archived,
        num_members: c.num_members,
        topic: c.topic?.value,
        purpose: c.purpose?.value,
        created: c.created,
      });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_user_info",
  "Look up a Slack user by id (read-only). Returns display name, real name, and timezone. Email is intentionally omitted.",
  {
    user: z.string().describe("User id, e.g. U0123ABCD."),
  },
  async ({ user }): Promise<ToolResult> => {
    try {
      const res = await bot.users.info({ user });
      const u = res.user as Record<string, any> | undefined;
      if (!u) return fail("No user returned.");
      return ok({
        id: u.id,
        name: u.name,
        real_name: u.real_name,
        display_name: u.profile?.display_name,
        title: u.profile?.title,
        tz: u.tz,
        is_bot: u.is_bot,
        deleted: u.deleted,
      });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_list_users",
  "List Slack workspace users (read-only). Returns id, name, real name, and bot flag. Email is intentionally omitted.",
  {
    limit: z.number().int().min(1).max(200).optional().describe("Max users to return (default 100)."),
    cursor: z.string().optional().describe("Pagination cursor from a previous response."),
  },
  async ({ limit, cursor }): Promise<ToolResult> => {
    try {
      const res = await bot.users.list({ limit: limit ?? 100, cursor });
      const members = (res.members ?? []).map((u) => {
        const uu = u as Record<string, any>;
        return {
          id: uu.id,
          name: uu.name,
          real_name: uu.real_name,
          display_name: uu.profile?.display_name,
          is_bot: uu.is_bot,
          deleted: uu.deleted,
        };
      });
      return ok({ members, next_cursor: res.response_metadata?.next_cursor || null });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

server.tool(
  "slack_search_messages",
  "Search messages across the workspace (read-only). Requires a user token (SLACK_USER_TOKEN with search:read) — bot tokens cannot search. Supports Slack search operators like in:#channel, from:@user, before:YYYY-MM-DD.",
  {
    query: z.string().describe('Search query, e.g. "deploy in:#general from:@someuser before:2026-01-01".'),
    count: z.number().int().min(1).max(100).optional().describe("Results per page (default 20)."),
    page: z.number().int().min(1).optional().describe("Page number (default 1)."),
  },
  async ({ query, count, page }): Promise<ToolResult> => {
    if (!searchClient) {
      return fail(
        "slack_search_messages requires a Slack user token. Set SLACK_USER_TOKEN (xoxp-...) with the search:read scope. Bot tokens cannot call search.messages.",
      );
    }
    try {
      const res = await searchClient.search.messages({ query, count: count ?? 20, page: page ?? 1 });
      const matches = (res.messages?.matches ?? []).map((m) => {
        const mm = m as Record<string, any>;
        return {
          ts: mm.ts,
          channel_id: mm.channel?.id,
          channel_name: mm.channel?.name,
          user: mm.user,
          username: mm.username,
          text: mm.text,
          permalink: mm.permalink,
        };
      });
      return ok({
        total: res.messages?.total ?? matches.length,
        page: res.messages?.paging?.page,
        pages: res.messages?.paging?.pages,
        matches,
      });
    } catch (e) {
      return fail(errText(e));
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("slack-readonly MCP server running on stdio");
