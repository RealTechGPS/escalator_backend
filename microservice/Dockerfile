FROM node:22-alpine

ENV TZ=UTC

# Set working directory inside container
WORKDIR /usr/src/app

# Copy package configurations
COPY package*.json ./

# Install dependencies
RUN npm install --production

# Copy remaining microservice code (consumer, producer, notification)
COPY . .

# By default, start the producer (overridden by command in docker-compose.yml)
CMD ["node", "producer/mqtt-producer.js"]
