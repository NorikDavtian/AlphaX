FROM node:20-alpine

WORKDIR /app

# No npm install needed — the script uses only Node built-ins (fs, fetch, Intl).
COPY package.json ./
COPY 0dte_matador.mjs ./

# Persist sinceId state to a mounted volume so restarts don't replay tweets.
ENV STATE_FILE=/data/0dte_state.json
RUN mkdir -p /data && chown -R node:node /app /data

USER node

# Poll loop. The script self-guards off market hours, so this is a no-op nights/weekends.
CMD ["sh", "-c", "while true; do node 0dte_matador.mjs; sleep 60; done"]
