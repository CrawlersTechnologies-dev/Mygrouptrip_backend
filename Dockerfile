FROM node:20-alpine AS deps

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package.json yarn.lock ./

RUN yarn install --frozen-lockfile


FROM node:20-alpine AS build

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

ENV NODE_OPTIONS=--max-old-space-size=4096

COPY --from=deps /app/node_modules ./node_modules
COPY . .

RUN yarn prisma generate
RUN yarn build


FROM node:20-alpine AS runtime

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat tini

ENV NODE_ENV=production
ENV PORT=8001

RUN addgroup -g 1001 -S nodejs && \
    adduser -S -u 1001 -G nodejs nodeapp

COPY --chown=nodeapp:nodejs package.json yarn.lock ./
COPY --chown=nodeapp:nodejs --from=build /app/node_modules ./node_modules
COPY --chown=nodeapp:nodejs --from=build /app/prisma ./prisma
COPY --chown=nodeapp:nodejs --from=build /app/dist ./dist

USER nodeapp

EXPOSE 8001

ENTRYPOINT ["/sbin/tini", "--"]

CMD ["node", "dist/src/server.js"]
