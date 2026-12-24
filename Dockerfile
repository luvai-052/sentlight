FROM node:24-slim
WORKDIR /app
COPY . .
# The website and extension are built into dist when the container starts, once its address is known.
RUN mkdir -p dist /data && chown node:node dist /data
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
USER node
EXPOSE 8787
CMD ["node", "scripts/start.mjs"]
