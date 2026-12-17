FROM node:22.15-slim

WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci

COPY bin ./bin
COPY src ./src
COPY examples ./examples
COPY site ./site
COPY SKILL.md README.md LICENSE ./

RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV PORT=4200
ENV SLINGRUN_DATA_DIR=/data

EXPOSE 4200

CMD ["sh", "-c", "node ./bin/slingrun.mjs cloud --host 0.0.0.0 --port ${PORT} --data-dir ${SLINGRUN_DATA_DIR} ${SLINGRUN_PUBLIC_URL:+--public-url $SLINGRUN_PUBLIC_URL}"]
