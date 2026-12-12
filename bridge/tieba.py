"""Read the public first floor only. Replies can contain unrelated artwork."""
import asyncio
import base64
import json
import sys
from urllib.parse import urlsplit

import aiotieba


async def thumbnail(client, image):
    url = urlsplit(image.src)
    if url.scheme != "https" or url.netloc not in {"tiebapic.baidu.com", "imgsrc.baidu.com"}:
        return None
    result = await client.get_image_bytes(image.src)
    if not result or not result.data or len(result.data) > 512 * 1024:
        return None
    data = result.data
    if data.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        return None
    return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")


async def read_thread(tid):
    async with aiotieba.Client() as client:
        posts = await client.get_posts(tid, pn=1, rn=2)
        if not posts or posts[0].floor != 1 or posts[0].tid != tid:
            raise ValueError("Missing first floor")
        first = posts[0]
        images = await asyncio.gather(*(thumbnail(client, img) for img in first.contents.imgs[:3]))
        if images and not any(images):
            raise ValueError("Missing artwork")
        return {
            "title": posts.thread.title[:180],
            "forum": posts.forum.fname[:60],
            "text": first.text[:6500],
            "images": [image for image in images if image],
        }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(read_thread(int(sys.argv[1]))), ensure_ascii=False))
