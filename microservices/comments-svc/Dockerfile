FROM node:26-alpine AS build

WORKDIR /usr/share/comments-svc

COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma

# postinstall runs `prisma generate`
RUN npm ci

COPY tsconfig.json tsconfig.build.json nest-cli.json .swcrc ./
COPY src ./src

RUN npm run build && npm prune --omit=dev

FROM node:26-alpine

ARG TARGETARCH=amd64
ARG GRPC_HEALTH_PROBE_VERSION=v0.4.64

# The probe's SHA-256 for each architecture, from the release's checksums.txt, so that a release asset that changed is
# refused rather than run by the health check: update them with the version
ARG GRPC_HEALTH_PROBE_SHA256_AMD64=c31c3681887865fc797338e2c8292c8b4316f608999b0a374d453b3bbc6efdd1
ARG GRPC_HEALTH_PROBE_SHA256_ARM64=40af53764b6991b7865373a56590ffe9794d3b888a345434f7085b7dde14095a

ADD https://github.com/grpc-ecosystem/grpc-health-probe/releases/download/${GRPC_HEALTH_PROBE_VERSION}/grpc_health_probe-linux-${TARGETARCH} /bin/grpc_health_probe

RUN case "$TARGETARCH" in \
      amd64) sha256="$GRPC_HEALTH_PROBE_SHA256_AMD64" ;; \
      arm64) sha256="$GRPC_HEALTH_PROBE_SHA256_ARM64" ;; \
      *) echo "No checksum of grpc_health_probe for $TARGETARCH" >&2; exit 1 ;; \
    esac \
  && echo "$sha256  /bin/grpc_health_probe" | sha256sum -c - \
  && chmod +x /bin/grpc_health_probe

WORKDIR /usr/share/comments-svc

COPY --from=build /usr/share/comments-svc/package.json /usr/share/comments-svc/prisma.config.ts ./
COPY --from=build /usr/share/comments-svc/prisma ./prisma
COPY --from=build /usr/share/comments-svc/node_modules ./node_modules
COPY --from=build /usr/share/comments-svc/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production

# The service.version of its traces: the deploy workflow builds the image with the commit it deploys. After the
# files, so that a new commit rebuilds no other layer.
ARG SERVICE_VERSION=
ENV SERVICE_VERSION=${SERVICE_VERSION}

EXPOSE 50051

USER node

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/main.js"]
