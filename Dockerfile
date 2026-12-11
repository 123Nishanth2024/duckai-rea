FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY duck-main/package.json duck-main/
RUN npm ci --omit=dev

COPY . .

RUN python3 -m pip install --no-cache-dir --break-system-packages -r captcha/requirements.txt

ENV NODE_ENV=production PYTHON=python3 HOST=0.0.0.0
EXPOSE 8899

CMD ["bash", "start.sh"]
