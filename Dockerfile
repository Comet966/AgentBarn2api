FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY protocol.mjs upstream.mjs server.mjs ./
USER node
ENV HOST=0.0.0.0
EXPOSE 8765
CMD ["node", "--env-file-if-exists=/run/secrets/agentbarn-bridge.env", "server.mjs"]
