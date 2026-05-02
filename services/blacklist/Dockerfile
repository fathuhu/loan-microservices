FROM node:18-alpine

WORKDIR /app

COPY . .

# Install root-level deps so libs/ can resolve kafkajs
RUN npm install

WORKDIR /app/services/blacklist

RUN npm install

RUN npm run build

CMD ["node", "dist/services/blacklist/src/main.js"]
