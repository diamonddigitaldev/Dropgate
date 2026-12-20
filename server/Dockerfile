# Use an official Node.js runtime as a parent image
FROM node:26-alpine

# The server's license, as package.json gives it
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

# Set the working directory in the container
WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install app dependencies
RUN npm ci

# Copy application source, and its license
COPY server.js accounts.js address-counts.js rendezvous.js ./
COPY views/ ./views/
COPY public/ ./public/
COPY LICENSE ./

# Expose the port the app runs on
EXPOSE 52443

# Health check to ensure the application is running
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:52443/api/info || exit 1

# Install su-exec for dropping privileges and add a non-root user
RUN apk add --no-cache su-exec && \
    addgroup -S dropgate && adduser -S dropgate -G dropgate && \
    chown -R dropgate:dropgate /app

# Entrypoint creates the data folders at runtime then drops to dropgate
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server.js"]
