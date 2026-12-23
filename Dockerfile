# Aigile-Switch：本機版（Node + SQLite，或設 DATABASE_URL 改用 Postgres）的容器。
# 用法：docker compose up -d，開 http://localhost:3000（帳號 admin、密碼 ADMIN_PASSWORD，沒設＝admin；第一次登入要先改）
# 連 Postgres：docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d（見 README「用 Postgres」）
# 網頁是 React 版：第一段建置出 dist/，執行映像預設送它
# 只複製靜態 dist，讓前端工具在建置主機原生執行，避免 QEMU 下 npm ci 失敗。
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web web
COPY public public
# 網頁跟伺服器共用選項和舊式 Git 請示的解析
COPY src/questions.js src/legacy-git-approval.js src/
RUN npm run web:build

FROM node:22-alpine

WORKDIR /app
# 照 package-lock 安裝執行要用的套件（hono、zod）與選用的 PDF 抽字、Postgres 驅動程式、公司目錄
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY . .
COPY --from=web /app/dist ./dist

# 資料（SQLite 與專案文件）放 /data，用 volume 保存；用內建的 node 使用者執行，不用 root
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
