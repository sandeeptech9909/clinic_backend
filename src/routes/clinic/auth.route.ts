import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppInstance } from "../types.ts";
import { assertRateLimit, resetRateLimit } from "../../lib/rate-limit.ts";
import { clearSessionCookies, sessionCookie } from "../../lib/session-cookie.ts";
import { AppError } from "../../lib/errors.ts";
import { selfSignupOpen } from "../../lib/signup-checks.ts";
import { emailField, passwordField } from "../../lib/validation.ts";
import { okResponseSchema } from "../../schemas/common.schema.ts";
import {
  changePasswordBodySchema,
  loginResponseSchema,
  registerClinicBodySchema,
  registerClinicResponseSchema,
  settingsResponseSchema,
  verifyOutcomeSchema, registerAvailabilityResponseSchema } from "../../schemas/clinic/auth.schema.ts";
import type { createAuthController } from "../../controllers/clinic/auth.controller.ts";

type AuthController = ReturnType<typeof createAuthController>;

function setSession(reply: FastifyReply, token: string, request: FastifyRequest) {
  reply.header("Set-Cookie", sessionCookie(token, request));
}

function clearSession(reply: FastifyReply, request: FastifyRequest) {
  reply.header("Set-Cookie", clearSessionCookies(request));
}

export function registerAuthRoutes(app: AppInstance, controller: AuthController) {
  app.post(
    "/auth/login",
    {
      schema: {
        body: z.object({ email: emailField, password: z.string().min(1).max(128) }),
        response: { 200: loginResponseSchema },
      },
    },
    async (request, reply) => {
      const accountKey = `login:acct:${request.body.email.trim().toLowerCase()}`;
      await assertRateLimit(`login:ip:${clientIp(request)}`, 30, 10 * 60_000);
      await assertRateLimit(accountKey, 8, 10 * 60_000);
      const result = await controller.login(request.body.email, request.body.password);
      await resetRateLimit(accountKey);
      setSession(reply, result.token, request);
      return result;
    },
  );

  app.post(
    "/auth/logout",
    {
      schema: { response: { 200: okResponseSchema } },
    },
    async (request, reply) => {
      clearSession(reply, request);
      return { ok: true as const };
    },
  );

  // Whether clinics may open an account themselves. Closed: ClinicTurn creates it after a demo.
  app.get("/auth/signup", { schema: { response: { 200: z.object({ open: z.boolean() }) } } }, async () => ({ open: selfSignupOpen() }));

  app.post(
    "/auth/register",
    {
      schema: {
        body: registerClinicBodySchema,
        response: { 200: registerClinicResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`register:ip:${clientIp(request)}`, 10, 60 * 60_000);
      if (!selfSignupOpen()) {
        throw new AppError(403, "New accounts are set up by ClinicTurn after a short demo. Book one on www.clinicturn.com/demo.", "signup_closed");
      }
      return controller.register(request.body);
    },
  );

  app.post(
    "/auth/verify-email",
    {
      schema: {
        body: z.object({ token: z.string().min(20).max(200), password: z.string().min(1).max(128).optional() }),
        response: { 200: verifyOutcomeSchema },
      },
    },
    async (request, reply) => {
      await assertRateLimit(`verify:ip:${clientIp(request)}`, 20, 60 * 60_000);
      const result = await controller.verifyEmail(request.body.token, request.body.password);
      if ("token" in result && result.token) setSession(reply, result.token, request);
      return result;
    },
  );

  app.post(
    "/auth/verify-code",
    {
      schema: {
        body: z.object({ email: emailField, code: z.string().regex(/^\d{6}$/) }),
        response: { 200: verifyOutcomeSchema },
      },
    },
    async (request, reply) => {
      await assertRateLimit(`verify-code:ip:${clientIp(request)}`, 20, 10 * 60_000);
      await assertRateLimit(`verify-code:acct:${request.body.email.trim().toLowerCase()}`, 8, 10 * 60_000);
      const result = await controller.verifyEmailCode(request.body.email, request.body.code);
      if ("token" in result && result.token) setSession(reply, result.token, request);
      return result;
    },
  );

  app.post(
    "/auth/setup-password",
    {
      schema: {
        body: z.object({ setupToken: z.string().min(20).max(500), password: passwordField }),
        response: { 200: loginResponseSchema },
      },
    },
    async (request, reply) => {
      await assertRateLimit(`setup:ip:${clientIp(request)}`, 10, 60 * 60_000);
      const result = await controller.setupPassword(request.body.setupToken, request.body.password);
      setSession(reply, result.token, request);
      return result;
    },
  );

  app.post(
    "/auth/registration-status",
    {
      schema: {
        body: z.object({ email: emailField }),
        response: { 200: z.object({ state: z.enum(["new", "pending", "ready", "archived"]) }) },
      },
    },
    async (request) => {
      await assertRateLimit(`register-status:ip:${clientIp(request)}`, 30, 10 * 60_000);
      return controller.registrationStatus(request.body.email);
    },
  );

  app.post(
    "/auth/register/availability",
    {
      schema: {
        body: z.object({ slug: z.string().max(60).optional(), phone: z.string().max(20).optional() }),
        response: { 200: registerAvailabilityResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`register-check:ip:${clientIp(request)}`, 120, 10 * 60_000);
      return controller.registerAvailability(request.body);
    },
  );

  app.post(
    "/auth/register/cancel",
    {
      schema: {
        body: z.object({ token: z.string().min(10).max(400) }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      await assertRateLimit(`register-cancel:ip:${clientIp(request)}`, 10, 60 * 60_000);
      return controller.cancelRegistration(request.body.token);
    },
  );

  app.post(
    "/auth/register/abandon",
    {
      schema: {
        body: z.object({ email: emailField }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      await assertRateLimit(`register-abandon:ip:${clientIp(request)}`, 10, 60 * 60_000);
      await assertRateLimit(`register-abandon:acct:${request.body.email.trim().toLowerCase()}`, 5, 60 * 60_000);
      return controller.abandonPendingRegistration(request.body.email);
    },
  );

  app.post(
    "/auth/resend-verification",
    {
      schema: {
        body: z.object({ email: emailField }),
        response: {
          200: z.object({
            ok: z.literal(true),
            sent: z.boolean(),
            cancelToken: z.string().optional(),
            devCode: z.string().optional(),
          }),
        },
      },
    },
    async (request) => {
      await assertRateLimit(`resend:ip:${clientIp(request)}`, 8, 60 * 60_000);
      await assertRateLimit(`resend:acct:${request.body.email.trim().toLowerCase()}`, 5, 60 * 60_000);
      return controller.resendVerification(request.body.email);
    },
  );

  app.get(
    "/auth/me",
    { schema: { response: { 200: settingsResponseSchema } } },
    async (request) => controller.me(request.headers.authorization || request.headers.cookie),
  );

  app.post(
    "/auth/password",
    {
      schema: {
        body: changePasswordBodySchema,
        response: { 200: loginResponseSchema },
      },
    },
    async (request, reply) => {
      await assertRateLimit(`password:ip:${clientIp(request)}`, 10, 60 * 60_000);
      const result = await controller.changePassword(
        request.headers.authorization || request.headers.cookie,
        request.body.currentPassword,
        request.body.nextPassword,
      );
      setSession(reply, result.token, request);
      return result;
    },
  );

  app.post(
    "/auth/forgot-password",
    {
      schema: {
        body: z.object({ email: emailField }),
        response: { 200: okResponseSchema },
      },
    },
    async (request) => {
      await assertRateLimit(`forgot:ip:${clientIp(request)}`, 8, 60 * 60_000);
      await assertRateLimit(`forgot:acct:${request.body.email.trim().toLowerCase()}`, 5, 60 * 60_000);
      return controller.requestPasswordReset(request.body.email);
    },
  );

  app.post(
    "/auth/reset-password",
    {
      schema: {
        body: z.object({ token: z.string().min(20).max(200), nextPassword: passwordField }),
        response: { 200: loginResponseSchema },
      },
    },
    async (request, reply) => {
      await assertRateLimit(`reset:ip:${clientIp(request)}`, 10, 60 * 60_000);
      const result = await controller.resetPassword(request.body.token, request.body.nextPassword);
      setSession(reply, result.token, request);
      return result;
    },
  );
}
