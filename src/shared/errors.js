export class AppError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

export function serializeError(err) {
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      details: err.details || {}
    };
  }
  return {
    code: "unknown_error",
    message: err && err.message ? err.message : String(err),
    details: {}
  };
}
