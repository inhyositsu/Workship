FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    procps \
    sudo \
    tmux \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @openai/codex@latest @anthropic-ai/claude-code@latest \
  && codex --version

RUN useradd --create-home --home-dir /home/worker --shell /bin/bash worker \
  && install -d -o worker -g worker /home/worker/Dev /home/worker/.local/bin /home/worker/.tmux

RUN printf 'worker ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/worker \
  && chmod 0440 /etc/sudoers.d/worker

# Keep the image as a template: bake only the stage-1 stub and fetch the
# canonical stage-2 bootstrap from the Workship server at task start.
COPY scripts/worker-bootstrap-stub.sh /usr/local/bin/workship-bootstrap.sh
COPY docker/worker-entrypoint.sh /usr/local/bin/workship-worker-entrypoint.sh

RUN chmod 0755 /usr/local/bin/workship-bootstrap.sh \
  && chmod 0755 /usr/local/bin/workship-worker-entrypoint.sh \
  && chown worker:worker /usr/local/bin/workship-bootstrap.sh /usr/local/bin/workship-worker-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/workship-worker-entrypoint.sh"]
