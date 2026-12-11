FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --chown=node:node server/content-safety/server.js ./server/content-safety/server.js
COPY --chown=node:node cloudfunctions/imgSecCheck/wechat-callback.js ./cloudfunctions/imgSecCheck/wechat-callback.js
COPY --chown=node:node cloudrun/content-safety/server.js ./cloudrun/content-safety/server.js
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/content-safety/server.js"]
