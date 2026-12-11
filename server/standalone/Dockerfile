FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
ENV NODE_ENV=production PORT=8080 NODE_OPTIONS=--max-old-space-size=192
WORKDIR /app
RUN install -d -o node -g node -m 700 /data
COPY --chown=node:node cloudfunctions/imgSecCheck/service.js cloudfunctions/imgSecCheck/wechat-callback.js ./cloudfunctions/imgSecCheck/
COPY --chown=node:node server/standalone/*.js ./server/standalone/
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/standalone/index.js"]
