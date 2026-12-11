# Образ для любого хостинга с Docker (Amvera, VPS, Render и др.)
FROM node:22-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY src ./src
COPY public ./public
COPY config ./config
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000
# База и резервные копии — в /data: подключите сюда постоянное хранилище
VOLUME ["/data"]
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
