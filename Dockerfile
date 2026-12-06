# Lightweight Node.js 22 image (no GUI, no Python)
FROM node:22-slim

WORKDIR /app

# Install dependencies first (cached Docker layer unless package*.json changes)
COPY package.json package-lock.json ./
RUN npm ci

# Copy TypeScript source and config, compile to dist/, then prune devDependencies
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Run compiled TypeScript worker
CMD ["node", "dist/index.js"]
