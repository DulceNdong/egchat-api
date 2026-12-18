FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --production
ARG CACHEBUST=1
COPY . .
EXPOSE 8080
ENV PORT=8080
CMD ["node", "index.firebase.js"]
