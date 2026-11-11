# ClinicTurn API (`clinic_backend`)

Fastify + MongoDB WhatsApp clinic queue backend.

## Layout

```
src/
  server.ts              # process entry
  app.ts                 # Fastify build + wiring
  domain.ts              # shared domain types / plan constants
  config/                # env
  db/                    # Mongo connection + seed
  infra/                 # local Redis helpers
  queue/                # BullMQ WhatsApp worker
  lib/                   # pure helpers (dates, phone, crypto, …)
  whatsapp/              # Meta Graph adapter (send, parse, templates API)
  schemas/               # Zod request/response contracts
    admin/ clinic/ public/ whatsapp/ …
  routes/                # HTTP route registration only
    admin/ clinic/ public/ whatsapp/ cron/ health/
  controllers/           # thin HTTP adapters → services
  services/              # business logic
    admin/ clinic/ whatsapp/ cron/ pricing/ email/ storage/ health/
    *.service.ts         # thin re-exports for app wiring
  repositories/          # Mongo data access
  tests/                 # node:test suites
```

Request flow: **route → controller → service → repository** (+ `whatsapp/` for Meta I/O).

## Scripts

```bash
npm run dev          # local API (nodemon)
npm run typecheck
npm test             # src/tests/*.test.ts
npm start            # production (.env.production)
```
