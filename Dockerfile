FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev=false
COPY . .
ENV NODE_ENV=production PORT=3000 DB_PATH=/data/twiggy.db NODE_NO_WARNINGS=1
EXPOSE 3000
CMD ["npx", "tsx", "src/server.ts"]
