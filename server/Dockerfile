FROM node:24-alpine
# openssl makes each iPhone's certificate for the MDM.
RUN apk add --no-cache openssl
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "src/index.js"]
