FROM node:20-bookworm-slim AS deps

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    g++ \
    make \
    python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    docker.io \
    git \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY . .
COPY --from=deps /app/node_modules ./node_modules
COPY scripts/workship-compose-entrypoint.js /usr/local/bin/workship-compose-entrypoint.js

RUN chmod 0755 /usr/local/bin/workship-compose-entrypoint.js

ENTRYPOINT ["/usr/local/bin/workship-compose-entrypoint.js"]
CMD ["node", "server/index.js"]
