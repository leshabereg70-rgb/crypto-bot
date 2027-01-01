FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY worker ./worker
RUN mkdir -p /app/data
ENV NODE_ENV=production
CMD ["node", "worker/agent.js"]
