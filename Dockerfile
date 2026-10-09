FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY index.js ./
COPY src ./src
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "index.js"]
