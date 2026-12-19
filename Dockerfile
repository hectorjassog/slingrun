FROM docker:28-cli AS client
FROM node:22-slim
COPY --from=client /usr/local/bin/docker /usr/local/bin/docker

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

COPY cloud-entry.sh ./
ENTRYPOINT ["sh","/app/cloud-entry.sh"]
