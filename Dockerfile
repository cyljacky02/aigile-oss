# Aigile-Switch 的容器。資料庫是 PostgreSQL，連線用 DATABASE_URL；docker compose up -d 會連資料庫一起起來
# 網頁是 React 版：第一段建置出 dist/，執行映像預設送它
# 只複製靜態 dist，讓前端工具在建置主機原生執行，避免 QEMU 下 npm ci 失敗。
FROM --platform=$BUILDPLATFORM node:26-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web web
COPY public public
# 網頁跟伺服器共用選項和舊式 Git 請示的解析
COPY src/messages/questions.ts src/messages/legacy-git-approval.ts src/messages/
RUN npm run web:build

FROM node:26-alpine

WORKDIR /app
# 照 package-lock 安裝執行要用的套件（hono、zod、pg）與選用的 PDF 抽字、公司目錄
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY . .
COPY --from=web /app/dist ./dist

# 專案文件和自動產生的主密鑰放 /data，用 volume 保存；用內建的 node 使用者執行，不用 root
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
