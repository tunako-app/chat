# Tunako Chat: the Nest server and the built SPA in one image (`docker build -t ghcr.io/tunako-app/chat .`).
# Behind a TLS-intercepting proxy, trust its CA from outside this file (a throwaway build context with the CA
# copied in): never bake a proxy or a CA into the committed image.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.base.json tsconfig.json tsconfig.build.json ./
COPY src src
COPY web web
RUN npm run build
# Only what runs: production dependencies, the built server and the built web app.
RUN npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY migrations migrations
COPY package.json .
USER node
EXPOSE 5101
# HOST defaults to 127.0.0.1 in the kit: a container must listen on all interfaces.
ENV HOST=0.0.0.0 PORT=5101
CMD ["node", "dist/main.js"]
