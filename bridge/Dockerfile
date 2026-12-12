FROM python:3.12-slim-bookworm AS reader
RUN pip install --no-cache-dir aiotieba==4.9.0

FROM node:24-bookworm-slim
COPY --from=reader /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=reader /usr/local/lib/libpython3.12.so.1.0 /usr/local/lib/
COPY --from=reader /usr/local/bin/python3.12 /usr/local/bin/
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 libffi8 libssl3 liblzma5 libbz2-1.0 zlib1g ca-certificates && rm -rf /var/lib/apt/lists/* && ldconfig && python3.12 -c "import aiotieba"
WORKDIR /srv
COPY --chown=node:node server.mjs feishu-cards.mjs bilibili.mjs tieba.py ./
USER node
CMD ["node", "/srv/server.mjs"]
