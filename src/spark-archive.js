/**
 * Full 2016 spark.mp4 from
 * https://web.archive.org/web/20160610162410im_/http://1.3.3.7/spark.mp4
 * (62,148,487 bytes). That object is larger than a single Workers asset, and
 * Archive.org answers worker fetches with 429, so the file is stored as
 * 20 MB parts under /cdn/1337/parts/ and stitched here.
 */
const SPARK_PATH = "/cdn/1337/spark-2016.mp4";
const SPARK_TOTAL = 62148487;
const PART_BYTES = 20 * 1024 * 1024;
const PART_COUNT = Math.ceil(SPARK_TOTAL / PART_BYTES);

export function isArchivedSpark(url) {
  return url.pathname === SPARK_PATH;
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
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
  return { start, end, partial: true };
}

async function readPartSlice(env, index, from, to) {
  const assetUrl = new URL(`/cdn/1337/parts/${index}`, "https://assets.local");
  const res = await env.ASSETS.fetch(new Request(assetUrl, { method: "GET" }));
  if (!res.ok || !res.body) throw new Error(`spark part ${index} missing`);
  const reader = res.body.getReader();
  let offset = 0;
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunkStart = offset;
    const chunkEnd = offset + value.byteLength - 1;
    offset += value.byteLength;
    if (chunkEnd < from) continue;
    const start = Math.max(from, chunkStart) - chunkStart;
    const end = Math.min(to, chunkEnd) - chunkStart;
    if (end >= start) chunks.push(value.subarray(start, end + 1));
    if (chunkEnd >= to) {
      await reader.cancel();
      break;
    }
  }
  return chunks;
}

function sparkStream(env, start, end) {
  let partIndex = Math.floor(start / PART_BYTES);
  let pos = start;
  return new ReadableStream({
    async pull(controller) {
      if (pos > end) {
        controller.close();
        return;
      }
      const partOrigin = partIndex * PART_BYTES;
      const sliceFrom = pos - partOrigin;
      const sliceTo = Math.min(end, partOrigin + PART_BYTES - 1) - partOrigin;
      const chunks = await readPartSlice(env, partIndex, sliceFrom, sliceTo);
      for (const chunk of chunks) controller.enqueue(chunk);
      pos = partOrigin + sliceTo + 1;
      partIndex += 1;
      if (pos > end || partIndex >= PART_COUNT) controller.close();
    },
  });
}

export async function handleArchivedSpark(request, env) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const range = parseRange(request.headers.get("Range"), SPARK_TOTAL);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${SPARK_TOTAL}` },
    });
  }
  const { start, end, partial } = range;
  const size = end - start + 1;
  const headers = new Headers({
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(size),
    "Cache-Control": "public, max-age=86400",
    "X-Spark-Source": "https://web.archive.org/web/20160610162410im_/http://1.3.3.7/spark.mp4",
    "X-Spark-Bytes": String(SPARK_TOTAL),
  });
  if (partial) headers.set("Content-Range", `bytes ${start}-${end}/${SPARK_TOTAL}`);
  if (method === "HEAD") {
    return new Response(null, { status: partial ? 206 : 200, headers });
  }
  return new Response(sparkStream(env, start, end), {
    status: partial ? 206 : 200,
    headers,
  });
}
