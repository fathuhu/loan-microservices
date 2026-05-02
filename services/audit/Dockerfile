FROM node:18

WORKDIR /app

COPY . .

# Install root-level deps so libs/ can resolve kafkajs during TypeScript compilation
RUN npm install

WORKDIR /app/services/audit

RUN npm install
RUN npm install -D @types/express @types/node

RUN npm run build

CMD ["node", "dist/services/audit/src/main.js"]