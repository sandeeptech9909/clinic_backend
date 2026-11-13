import type { StaffRecord } from "../../domain.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";

type AuthService = ReturnType<typeof createAuthService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAuthController(auth: AuthService, actor: ActorFn) {
  return {
    login: (email: string, password: string) => auth.login(email, password),
    register: (body: Parameters<AuthService["registerClinic"]>[0]) => auth.registerClinic(body),
    verifyEmail: (token: string, password?: string) => auth.verifyEmail(token, password),
    verifyEmailCode: (email: string, code: string) => auth.verifyEmailCode(email, code),
    setupPassword: (setupToken: string, password: string) => auth.setupPassword(setupToken, password),
    registrationStatus: (email: string) => auth.registrationStatus(email),
    registerAvailability: (input: { slug?: string; phone?: string }) => auth.registerAvailability(input),
    cancelRegistration: (token: string) => auth.cancelRegistration(token),
    abandonPendingRegistration: (email: string) => auth.abandonPendingRegistration(email),
    resendVerification: (email: string) => auth.resendVerification(email),
    me: async (header: string | undefined) => auth.settings(await actor(header)),
    changePassword: async (
      header: string | undefined,
      currentPassword: string,
      nextPassword: string,
    ) => auth.changePassword(await actor(header), currentPassword, nextPassword),
    requestPasswordReset: (email: string) => auth.requestPasswordReset(email),
    resetPassword: (token: string, nextPassword: string) => auth.resetPassword(token, nextPassword),
  };
}
