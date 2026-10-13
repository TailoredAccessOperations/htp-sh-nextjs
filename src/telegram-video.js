/**
 * Telegram video proxy.
 *
 * The bot token stays on the worker. Clients receive video bytes only —
 * never a file URL, file_id, or token. Public post ebkpablo/68 is marked
 * protected, so Telegram will not hand that message to a bot that is not in
 * the channel. The pinned channel video is the history getChat can see, and
 * it is what we stream when the requested post is unreadable.
 */

const TG_API = "https://api.telegram.org/bot";
const ALLOWED_CHANNEL = "ebkpablo";
const MAX_BUFFER = 8 * 1024 * 1024;

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

async function tg(botToken, method, params) {
  const url = new URL(`${TG_API}${botToken}/${method}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const description = data?.description || `Telegram ${method} failed`;
    throw new Error(description);
  }
  return data.result;
}

export function extractVideoFileId(message) {
  if (!message) return null;
  if (message.video?.file_id) return message.video.file_id;
  if (message.animation?.file_id) return message.animation.file_id;
  if (message.document?.mime_type?.startsWith("video/") && message.document.file_id) {
    return message.document.file_id;
  }
  return null;
}

function videoMeta(message) {
  const fileId = extractVideoFileId(message);
  if (!fileId) return null;
  const media = message.video || message.animation || message.document;
  return {
    fileId,
    messageId: message.message_id,
    mime: media.mime_type || "video/mp4",
    bytes: media.file_size || 0,
  };
}

async function messageFromUpdates(botToken, chatId, messageId) {
  const updates = await tg(botToken, "getUpdates", {
    offset: "-100",
    limit: "100",
    allowed_updates: JSON.stringify(["channel_post", "edited_channel_post"]),
  });
  for (const update of updates) {
    const msg = update.channel_post || update.edited_channel_post;
    if (msg && msg.chat?.id === chatId && msg.message_id === messageId) return msg;
  }
  return null;
}

/**
 * Resolve a playable file for one allowlisted channel.
 * Requested post first, then the pinned channel video.
 */
async function resolveVideo(botToken, channel, messageId) {
  const chat = await tg(botToken, "getChat", { chat_id: `@${channel}` });
  const pinned = chat.pinned_message || null;

  if (pinned && pinned.message_id === messageId) {
    const meta = videoMeta(pinned);
    if (meta) return { ...meta, via: "pinned" };
  }

  let fromUpdates = null;
  try {
    fromUpdates = await messageFromUpdates(botToken, chat.id, messageId);
  } catch {
    fromUpdates = null;
  }
  const updateMeta = videoMeta(fromUpdates);
  if (updateMeta) return { ...updateMeta, via: "updates" };

  const pinnedMeta = videoMeta(pinned);
  if (pinnedMeta) {
    return { ...pinnedMeta, via: "pinned-fallback", requested: messageId };
  }
  return null;
}

function parseSingleRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    const suffix = end;
    if (!suffix) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || end < start) {
    return null;
  }
  return { start, end };
}

function videoHeaders(mime, size, via, servedId) {
  const exact = via !== "pinned-fallback";
  return {
    "Content-Type": mime || "video/mp4",
    "Content-Length": String(size),
    "Accept-Ranges": "bytes",
    "Cache-Control": exact ? "public, max-age=3600" : "public, max-age=60",
    "X-Content-Type-Options": "nosniff",
    "X-HTP-Video-Message": String(servedId),
    "X-HTP-Video-Via": via,
  };
}

function rangeResponse(buf, range, mime, via, servedId) {
  const { start, end } = range;
  const slice = buf.subarray(start, end + 1);
  const headers = videoHeaders(mime, slice.byteLength, via, servedId);
  headers["Content-Range"] = `bytes ${start}-${end}/${buf.byteLength}`;
  return new Response(slice, { status: 206, headers });
}

function cacheUrlFor(request) {
  const url = new URL(request.url);
  url.search = "";
  return new Request(url.toString(), { method: "GET" });
}

async function loadFile(botToken, fileId) {
  const file = await tg(botToken, "getFile", { file_id: fileId });
  const fileUrl = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
  const upstream = await fetch(fileUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; HTP/1.0)" },
  });
  if (!upstream.ok && upstream.status !== 206) {
    throw new Error("Telegram file fetch failed");
  }
  const len = Number(upstream.headers.get("Content-Length") || file.file_size || 0);
  if (!len || len > MAX_BUFFER) {
    throw new Error("Video is too large to cache on the worker");
  }
  const buf = new Uint8Array(await upstream.arrayBuffer());
  return buf;
}

export function parseTelegramVideoRequest(url) {
  const cdn = url.pathname.match(/^\/cdn\/([1-3])\/([A-Za-z0-9_]{3,32})\/(\d{1,10})\.mp4$/);
  if (cdn) {
    return { node: cdn[1], channel: cdn[2], messageId: Number(cdn[3]) };
  }
  if (url.pathname === "/telegram/video") {
    const channel = url.searchParams.get("channel") || ALLOWED_CHANNEL;
    const messageId = Number(url.searchParams.get("message_id") || "68");
    if (!Number.isInteger(messageId)) return null;
    return { node: "0", channel, messageId };
  }
  return null;
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {object} ctx
 */
export async function handleTelegramVideo(request, env, ctx) {
  const url = new URL(request.url);
  const parsed = parseTelegramVideoRequest(url);
  if (!parsed) return json({ error: "Not found" }, 404);
  if (parsed.channel !== ALLOWED_CHANNEL || parsed.messageId < 1) {
    return json({ error: "Unknown channel" }, 404);
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return json({ error: "Bot token not configured" }, 500);

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return json({ error: "Method not allowed" }, 405);

  const wantsMeta = (request.headers.get("Accept") || "").includes("application/json");

  try {
    const cache = caches.default;
    const cacheKey = cacheUrlFor(request);
    const cached = await cache.match(cacheKey);

    let body = null;
    let mime = cached?.headers.get("Content-Type") || "video/mp4";
    let via = cached?.headers.get("X-HTP-Video-Via") || "";
    let servedId = cached?.headers.get("X-HTP-Video-Message") || "";

    if (!cached) {
      const resolved = await resolveVideo(botToken, parsed.channel, parsed.messageId);
      if (!resolved) {
        return json({
          error: "Message not found",
          channel: parsed.channel,
          messageId: parsed.messageId,
        }, 404);
      }
      // file_id and the file URL never leave the worker.
      body = await loadFile(botToken, resolved.fileId);
      mime = resolved.mime;
      via = resolved.via;
      servedId = String(resolved.messageId);
      const full = new Response(body.slice(), {
        status: 200,
        headers: videoHeaders(mime, body.byteLength, via, servedId),
      });
      const store = cache.put(cacheKey, full.clone());
      if (ctx) ctx.waitUntil(store);
      else await store;
    } else {
      body = new Uint8Array(await cached.arrayBuffer());
    }

    if (wantsMeta) {
      return json({
        ok: true,
        channel: parsed.channel,
        messageId: parsed.messageId,
        servedMessageId: Number(servedId),
        via,
        bytes: body.byteLength,
        mime,
      });
    }

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: videoHeaders(mime, body.byteLength, via, servedId),
      });
    }

    const range = parseSingleRange(request.headers.get("Range"), body.byteLength);
    if (request.headers.get("Range") && !range) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${body.byteLength}` },
      });
    }
    if (range) return rangeResponse(body, range, mime, via, servedId);

    return new Response(body, {
      status: 200,
      headers: videoHeaders(mime, body.byteLength, via, servedId),
    });
  } catch (error) {
    console.error("[Telegram Video]", error?.message || "failed");
    return json({ error: "Video unavailable" }, 502);
  }
}
