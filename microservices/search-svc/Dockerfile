FROM node:26-alpine AS build

WORKDIR /usr/share/search-svc

COPY package.json package-lock.json ./

RUN npm ci

COPY tsconfig.json tsconfig.build.json nest-cli.json .swcrc ./
COPY src ./src

RUN npm run build && npm prune --omit=dev

FROM node:26-alpine

ARG TARGETARCH=amd64
ARG GRPC_HEALTH_PROBE_VERSION=v0.4.64

ADD https://github.com/grpc-ecosystem/grpc-health-probe/releases/download/${GRPC_HEALTH_PROBE_VERSION}/grpc_health_probe-linux-${TARGETARCH} /bin/grpc_health_probe

RUN chmod +x /bin/grpc_health_probe

WORKDIR /usr/share/search-svc

COPY --from=build /usr/share/search-svc/package.json ./
COPY --from=build /usr/share/search-svc/node_modules ./node_modules
COPY --from=build /usr/share/search-svc/dist ./dist

ENV NODE_ENV=production

# The service.version of its traces: the deploy workflow builds the image with the commit it deploys. After the
# files, so that a new commit rebuilds no other layer.
ARG SERVICE_VERSION=
ENV SERVICE_VERSION=${SERVICE_VERSION}

EXPOSE 50051

USER node

CMD ["node", "dist/main.js"]
