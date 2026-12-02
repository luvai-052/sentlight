FROM node:24-slim
WORKDIR /app
COPY package.json index.js ./
COPY src ./src
COPY public ./public
RUN mkdir -p /data && chown node:node /data
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
USER node
EXPOSE 8787
CMD ["node", "index.js"]
