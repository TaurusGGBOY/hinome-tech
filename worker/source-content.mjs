import { sourceLink } from './fields.mjs';

const textLimit = 6500;
const imageLimit = 512 * 1024;
const bilibiliHeaders = { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' };

async function download(url, headers, timeout = 8000) {
  return fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
}

async function readBytes(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel();
    throw new Error('source_unavailable');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('source_unavailable');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function textOf(value) {
  return value.replace(/\s+/g, ' ').trim().slice(0, textLimit);
}

function contentType(response) {
  return (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
}

async function imageOf(response) {
  const type = contentType(response);
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    await response.body?.cancel();
    throw new Error('source_unavailable');
  }
  const bytes = await readBytes(response, imageLimit);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  if (!binary) throw new Error('source_unavailable');
  return 'data:' + type + ';base64,' + btoa(binary);
}

async function bilibiliFrames(sprites) {
  const images = await Promise.allSettled(sprites.slice(0, 3).map(async (source) => {
    const sprite = new URL(source, 'https://bimp.hdslb.com');
    if (sprite.origin !== 'https://bimp.hdslb.com' ||
        !/^\/(?:videoshot[^/]*\/)+[a-z0-9_-]+\.jpg$/i.test(sprite.pathname)) {
      throw new Error('source_unavailable');
    }
    sprite.pathname += '@1600w.jpg';
    return imageOf(await download(sprite, bilibiliHeaders));
  }));
  return images.flatMap((image) => image.status === 'fulfilled' ? [image.value] : []);
}

function fetchBridgeSource(env, endpoint, params) {
  if (!env.FEISHU_BRIDGE_URL || !env.FEISHU_BRIDGE_TOKEN) throw new Error('source_unavailable');
  return fetch(new URL(endpoint, env.FEISHU_BRIDGE_URL), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.FEISHU_BRIDGE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    redirect: 'manual',
    signal: AbortSignal.timeout(21_000),
  });
}

async function tiebaContent(id, env) {
  try {
    const response = await fetchBridgeSource(env, '/sources/tieba', { id });
    const data = JSON.parse(new TextDecoder().decode(await readBytes(response, 3 * 1024 * 1024)));
    const images = data.images;
    if (!Array.isArray(images) || images.length > 3 ||
        images.some(value => !/^data:image\/(jpeg|png|webp);base64,[a-zA-Z0-9+/]+=*$/.test(value))) {
      throw new Error('invalid_images');
    }
    const text = textOf(data.text);
    if (!images.length && text.length < 70) throw new Error('missing_body');
    return { kind: '贴吧首楼', title: textOf(data.title), forum: data.forum, text, images };
  } catch {
    throw new Error('tieba_unavailable');
  }
}

async function bilibiliContent(url, env) {
  const video = /^\/video\/(BV[a-z0-9]+)\/?$/i.exec(url.pathname);
  if (!video) throw new Error('source_unavailable');
  const page = Number(url.searchParams.get('p') ?? 1);
  const response = await fetchBridgeSource(env, '/sources/bilibili', { bvid: video[1], page });
  const source = JSON.parse(new TextDecoder().decode(await readBytes(response, 64 * 1024)));
  const images = await bilibiliFrames(source.sprites ?? []);
  const subtitles = textOf(source.subtitles ?? '');
  if (!images.length && !subtitles) throw new Error('source_unavailable');
  const author = typeof source.author === 'string' ? textOf(source.author).slice(0, 60) : '';
  const description = typeof source.description === 'string' ? textOf(source.description).slice(0, 800) : '';
  const tags = Array.isArray(source.tags)
    ? source.tags
      .filter((tag) => typeof tag === 'string' && tag.trim())
      .map((tag) => tag.trim().slice(0, 30))
      .slice(0, 15)
    : [];
  return {
    kind: 'B站视频',
    title: textOf(source.title ?? ''),
    ...(author && { author }),
    ...(description && { description }),
    ...(tags.length && { tags }),
    subtitles,
    images,
  };
}

async function webpageContent(response, paragraphs = 'article p, main p, [role="main"] p, article li, main li, [role="main"] li') {
  const type = contentType(response);
  if (type.startsWith('image/')) return { kind: '图片', images: [await imageOf(response)] };
  if (type !== 'text/html' && type !== 'text/plain') {
    await response.body?.cancel();
    throw new Error('source_unavailable');
  }
  let title = '';
  let text = '';
  if (type === 'text/plain') {
    text = new TextDecoder().decode(await readBytes(response, 768 * 1024));
  } else {
    // Large inline assets can surround the article. Scan through EOF so a late
    // video still disqualifies the page, without retaining the HTML or output.
    const limit = 48 * 1024 * 1024;
    if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
      await response.body?.cancel();
      throw new Error('source_unavailable');
    }
    let remaining = limit;
    const bounded = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new Error('source_unavailable');
        controller.enqueue(chunk);
      },
    }));
    let embeddedVideo = false;
    const filter = new HTMLRewriter()
      .on('title', { text(node) { if (title.length < 180) title += node.text.slice(0, 180 - title.length); } })
      .on('video[src], video source[src], iframe[src*="youtube"], iframe[src*="bilibili"], iframe[src*="douyin"]', {
        element() { embeddedVideo = true; },
      })
      .on('header, nav, aside, footer, form, script, style, noscript, [hidden], [aria-hidden="true"]', {
        element(node) { node.remove(); },
      });
    // remove() only filters output. Read paragraphs from that filtered stream
    // so text inside hidden elements and scripts cannot enter the model input.
    const rewriter = new HTMLRewriter()
      .on(paragraphs, {
        text(node) {
          if (text.length < textLimit) text += node.text.slice(0, textLimit - text.length);
          if (text.length < textLimit && node.lastInTextNode) text += ' ';
        },
      });
    const filtered = filter.transform(new Response(bounded, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }));
    await rewriter.transform(filtered).body.pipeTo(new WritableStream({ write() {} }));
    if (embeddedVideo) throw new Error('source_unavailable');
  }
  text = textOf(text);
  if (text.length < 70) throw new Error('source_unavailable');
  return { kind: '网页正文', title: textOf(title).slice(0, 180), text, images: [] };
}

export async function inspectSource(value, env) {
  let url = new URL(sourceLink(value));
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (url.hostname === 'tieba.baidu.com' || url.hostname === 'tieba.baidu.cn') {
        const thread = /^\/p\/([1-9]\d{0,18})\/?$/.exec(url.pathname);
        if (thread) return tiebaContent(thread[1], env);
      }
      if ((url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) &&
          url.pathname.startsWith('/video/')) return await bilibiliContent(url, env);
      const opus = url.hostname === 't.bilibili.com'
        ? /^\/(\d{1,20})\/?$/.exec(url.pathname)
        : ['m.bilibili.com', 'www.bilibili.com', 'bilibili.com'].includes(url.hostname) &&
          /^\/opus\/(\d{1,20})\/?$/.exec(url.pathname);
      if (opus) {
        const article = await fetchBridgeSource(env, '/sources/bilibili-article', { id: opus[1] });
        return await webpageContent(article, '.opus-module-content p, .opus-module-content .opus-pic-view__caption');
      }
      if (/(^|\.)(youtube\.com|youtu\.be|douyin\.com|tiktok\.com|bilibili\.com)$/.test(url.hostname) &&
          !url.pathname.startsWith('/read/')) throw new Error('source_unavailable');
      const response = await download(url, undefined, 25_000);
      const location = response.headers.get('Location');
      if (response.status < 300 || response.status >= 400 || !location) return await webpageContent(response);
      await response.body?.cancel();
      url = new URL(sourceLink(new URL(location, url).href));
    }
  } catch {
    throw new Error('source_unavailable');
  }
  throw new Error('source_unavailable');
}
