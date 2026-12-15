FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force
COPY tsconfig.json ./
COPY db ./db
COPY packages ./packages
COPY services ./services
ENV NODE_ENV=production
USER node
ARG SERVICE
ENV SERVICE=${SERVICE}
CMD ["sh", "-c", "exec node --import tsx services/$SERVICE/src/main.ts"]
