import "./config/env.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { initSentry } from "./lib/sentry.js";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";
import { requestId } from "./middleware/request-id.js";
import { touchLastActive } from "./middleware/activity.js";
import { nudgeRouter } from "./nudges/routes.js";
import { errorHandler, notFoundHandler } from "./middleware/errors.js";
import { healthRouter } from "./routes/health.js";
import { meRouter } from "./routes/me.js";
import { releaseRouter } from "./routes/releases.js";
import { walletsRouter } from "./routes/wallets.js";
import { accountsRouter } from "./routes/accounts.js";
import { categoriesRouter } from "./routes/categories.js";
import { transactionsRouter } from "./routes/transactions.js";
import { stablecoinRouter } from "./routes/stablecoins.js";
import { knownEntitiesRouter } from "./routes/known-entities.js";
import { importsRouter } from "./routes/imports.js";
import { reviewsRouter } from "./routes/reviews.js";
import { insightsRouter } from "./routes/insights.js";
import { rulesRouter } from "./routes/rules.js";
import { taxRouter } from "./routes/tax.js";
import { budgetsRouter } from "./routes/budgets.js";
import { goalsRouter } from "./routes/goals.js";
import { currencyRouter } from "./routes/currency.js";
import { integrationsRouter } from "./routes/integrations.js";
import { emailsRouter } from "./routes/emails.js";
import { billingRouter, billingWebhookRouter } from "./routes/billing.js";
import { solanaImportRouter } from "./features/solana-import/router.js";

initSentry();

export const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(requestId);
app.use(pinoHttp({ logger }));
app.use(helmet());
app.use(
  cors({
    origin: env.WEB_ORIGIN,
    credentials: true,
  }),
);
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
);
// Bachs signs the raw request body, so the webhook route is parsed before
// express.json runs and leaves a Buffer in req.body.
// Before the routers, so it sees every authenticated request including ones
// that never reach a handler. Cheap by design: it only reads the token, and only
// writes at most once every ten minutes per account.
app.use(touchLastActive);

app.use("/v1/billing/webhook", express.raw({ type: "application/json", limit: "1mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "50kb" }));
app.use(express.raw({ type: ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/csv", "text/plain", "application/ofx", "application/x-ofx", "application/qfx"], limit: "15mb" }));

app.get("/", (_req, res) => {
  res.json({ name: "dobby-api", status: "ok", version: "v1" });
});
app.use("/health", healthRouter);

// Clerk must run before any protected route that reads authentication state.
// Keep liveness/readiness endpoints above it so deployment diagnostics do not
// depend on Clerk request parsing.
app.use(clerkMiddleware());

// Every /v1 response is scoped to one user behind a Bearer token, so it must
// never be stored by a shared cache. Set here rather than at the edge: this
// header travels with the response through the Vercel proxy, whereas edge
// header rules are not applied to responses an external rewrite forwards.
app.use("/v1", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

app.use("/v1/me", meRouter);
app.use("/v1/wallets", walletsRouter);
app.use("/v1/accounts", accountsRouter);
app.use("/v1/categories", categoriesRouter);
app.use("/v1/transactions", transactionsRouter);
app.use("/v1/stablecoin-events", stablecoinRouter);
app.use("/v1/known-entities", knownEntitiesRouter);
app.use("/v1/imports", importsRouter);
app.use("/v1/reviews", reviewsRouter);
app.use("/v1/insights", insightsRouter);
app.use("/v1/rules", rulesRouter);
app.use("/v1/tax", taxRouter);
app.use("/v1/budgets", budgetsRouter);
app.use("/v1/goals", goalsRouter);
app.use("/v1/currency", currencyRouter);
app.use("/v1/integrations", integrationsRouter);
app.use("/v1/emails", emailsRouter);
app.use("/v1/billing", billingWebhookRouter);
app.use("/v1/billing", billingRouter);
app.use("/v1/solana-import", solanaImportRouter);
app.use("/v1/nudges", nudgeRouter);
app.use("/v1/releases", releaseRouter);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
