export class AppError extends Error {
  statusCode: number;
  code?: string;
  /** Extra values the screen can act on (for example the payment links of a lapsed plan). */
  details?: Record<string, unknown>;

  constructor(statusCode: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
