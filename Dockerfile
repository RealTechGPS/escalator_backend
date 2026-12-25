FROM node:22-alpine

ENV TZ=UTC
ENV NODE_ENV=production

WORKDIR /usr/src/app

# Copy manifests and Prisma config/schema first for layer caching
COPY package*.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma

# Install dependencies (includes Prisma CLI for client generation & manual migrate deploy)
RUN npm ci

# Generate Prisma Client
RUN npx prisma generate

# Copy application source
COPY src ./src

# Drop privileges
RUN chown -R node:node /usr/src/app
USER node

EXPOSE 5000

CMD ["node", "src/server.js"]
