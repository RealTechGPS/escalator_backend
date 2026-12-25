FROM node:22-alpine

ENV TZ=UTC
ENV NODE_ENV=production

WORKDIR /usr/src/app

# Copy package manifests first for layer caching
COPY package*.json ./

# Install production dependencies deterministically
RUN npm ci --omit=dev

# Copy microservice source code
COPY . .

# Drop privileges
RUN chown -R node:node /usr/src/app
USER node

# Default command (overridden per service in docker-compose.yml)
CMD ["node", "producer/mqtt-producer.js"]
