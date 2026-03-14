import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import sharp from "sharp";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(__dirname, ".state.json");
const MAX_IMAGE_DIM = 1024;

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {}
  return { readMessageIds: [] };
}

function saveState() {
  writeFileSync(STATE_FILE, JSON.stringify({ readMessageIds: [...readMessageIds] }));
}

async function fetchImageAsBase64(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const resized = await sharp(buf)
      .resize(MAX_IMAGE_DIM, MAX_IMAGE_DIM, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return resized.toString("base64");
  } catch {
    return null;
  }
}

const API_KEY = process.env.LINQ_API_KEY;
const FROM_PHONE = process.env.LINQ_FROM_PHONE;
const TO_PHONE = process.env.LINQ_TO_PHONE;
const BASE_URL = "https://api.linqapp.com/api/partner";

if (!API_KEY || !FROM_PHONE || !TO_PHONE) {
  console.error("Missing required environment variables: LINQ_API_KEY, LINQ_FROM_PHONE, LINQ_TO_PHONE");
  process.exit(1);
}

// Track message IDs we've already returned — persisted across restarts
const state = loadState();
const readMessageIds = new Set(state.readMessageIds);

async function linq(method, path, body) {
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE_URL}${path}`, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Linq API ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

const server = new McpServer({
  name: "imsg",
  version: "1.0.0",
});

// Send a message - either start a new chat or reply to existing
server.tool(
  "send_message",
  "Send an iMessage/SMS to Jeshurun. If chat_id is provided, sends to that existing chat. Otherwise starts a new conversation.",
  {
    text: z.string().optional().describe("The message text to send"),
    media_url: z
      .string()
      .optional()
      .describe("HTTPS URL of an image/file to send (up to 10MB). Can be combined with text."),
    chat_id: z
      .string()
      .optional()
      .describe("Existing chat ID to reply to. If omitted, creates a new chat."),
  },
  async ({ text, media_url, chat_id }) => {
    try {
      const parts = [];
      if (text) parts.push({ type: "text", value: text });
      if (media_url) parts.push({ type: "media", url: media_url });
      if (parts.length === 0) throw new Error("Must provide text or media_url");

      let result;
      if (chat_id) {
        result = await linq("POST", `/v3/chats/${chat_id}/messages`, {
          message: { parts },
        });
      } else {
        result = await linq("POST", "/v3/chats", {
          from: FROM_PHONE,
          to: [TO_PHONE],
          message: { parts },
        });
      }
      // Track sent message so it's in our read set
      const msgId = result?.message?.id || result?.chat?.message?.id;
      if (msgId) {
        readMessageIds.add(msgId);
        saveState();
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// List chats (inbox)
server.tool(
  "inbox",
  "List recent iMessage/SMS conversations. Shows chat IDs, participants, and last activity.",
  {
    limit: z
      .coerce.number()
      .optional()
      .default(20)
      .describe("Number of chats to return (max 100)"),
    cursor: z
      .string()
      .optional()
      .describe("Pagination cursor for next page"),
  },
  async ({ limit, cursor }) => {
    try {
      const params = new URLSearchParams({ from: FROM_PHONE, limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const result = await linq("GET", `/v3/chats?${params}`);
      const summary = result.chats.map((c) => ({
        id: c.id,
        service: c.service,
        is_group: c.is_group,
        participants: c.handles
          .filter((h) => !h.is_me)
          .map((h) => h.handle)
          .join(", "),
        updated_at: c.updated_at,
        display_name: c.display_name,
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { chats: summary, next_cursor: result.next_cursor },
              null,
              2
            ),
          },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// Get message history for a chat
server.tool(
  "messages",
  "Get message history for a conversation. Can filter to show only unread messages.",
  {
    chat_id: z.string().describe("The chat ID to get messages from"),
    limit: z
      .coerce.number()
      .optional()
      .default(50)
      .describe("Number of messages to return (max 100)"),
    unread_only: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true, only return unread messages"),
    since: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp. Only return messages after this time."),
    cursor: z
      .string()
      .optional()
      .describe("Pagination cursor for next page"),
  },
  async ({ chat_id, limit, unread_only, since, cursor }) => {
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const result = await linq(
        "GET",
        `/v3/chats/${chat_id}/messages?${params}`
      );

      let messages = result.messages || [];
      if (unread_only) {
        messages = messages.filter((m) => !m.is_read && !m.is_from_me);
      }
      if (since) {
        const sinceDate = new Date(since).getTime();
        messages = messages.filter((m) => new Date(m.sent_at || m.created_at).getTime() > sinceDate);
      }

      const formatted = messages.map((m) => ({
        id: m.id,
        from: m.from_handle?.handle || (m.is_from_me ? "me" : "unknown"),
        is_from_me: m.is_from_me,
        text: m.parts
          ?.filter((p) => p.type === "text")
          .map((p) => p.value)
          .join(" "),
        media: m.parts
          ?.filter((p) => p.type === "media")
          .map((p) => p.url),
        sent_at: m.sent_at || m.created_at,
        is_read: m.is_read,
        delivery_status: m.delivery_status,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { messages: formatted, next_cursor: result.next_cursor },
              null,
              2
            ),
          },
        ],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// Block until a new message arrives
server.tool(
  "wait_for_message",
  "Blocks until a new inbound message arrives in the chat. Returns the new message(s). Use this to wait for Jeshurun's next reply.",
  {
    chat_id: z.string().describe("The chat ID to watch"),
    poll_interval: z
      .coerce.number()
      .optional()
      .default(3000)
      .describe("Polling interval in ms (default 3000)"),
    timeout: z
      .coerce.number()
      .optional()
      .default(300000)
      .describe("Max time to wait in ms before returning empty (default 300000 = 5 min)"),
  },
  async ({ chat_id, poll_interval, timeout }) => {
    try {
      const fetchUnread = async () => {
        const result = await linq(
          "GET",
          `/v3/chats/${chat_id}/messages?limit=50`
        );
        return (result.messages || []).filter(
          (m) => !m.is_from_me && !readMessageIds.has(m.id)
        );
      };

      const formatAndBuildContent = async (msgs) => {
        const content = [];
        for (const m of msgs) {
          const text = m.parts
            ?.filter((p) => p.type === "text")
            .map((p) => p.value)
            .join(" ");
          const mediaUrls = m.parts
            ?.filter((p) => p.type === "media")
            .map((p) => p.url) || [];

          content.push({
            type: "text",
            text: JSON.stringify({
              id: m.id,
              from: m.from_handle?.handle || "unknown",
              text,
              media_count: mediaUrls.length,
              sent_at: m.sent_at || m.created_at,
            }),
          });

          for (const url of mediaUrls) {
            const b64 = await fetchImageAsBase64(url);
            if (b64) {
              content.push({ type: "image", data: b64, mimeType: "image/jpeg" });
            } else {
              content.push({ type: "text", text: `[media: ${url}]` });
            }
          }
        }
        return content;
      };

      const markRead = async (msgs) => {
        for (const m of msgs) readMessageIds.add(m.id);
        saveState();
        await linq("POST", `/v3/chats/${chat_id}/read`).catch(() => {});
      };

      // Check immediately first
      let newMsgs = await fetchUnread();
      if (newMsgs.length > 0) {
        await markRead(newMsgs);
        return { content: await formatAndBuildContent(newMsgs) };
      }

      // Nothing queued — poll until something arrives or timeout
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, poll_interval));
        newMsgs = await fetchUnread();
        if (newMsgs.length > 0) {
          await markRead(newMsgs);
          return { content: await formatAndBuildContent(newMsgs) };
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ messages: [], timed_out: true }, null, 2) }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

// Mark a chat as read
server.tool(
  "mark_read",
  "Mark all messages in a chat as read. Use after responding to messages so polling works correctly.",
  {
    chat_id: z.string().describe("The chat ID to mark as read"),
  },
  async ({ chat_id }) => {
    try {
      await linq("POST", `/v3/chats/${chat_id}/read`);
      return {
        content: [{ type: "text", text: "Chat marked as read." }],
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
