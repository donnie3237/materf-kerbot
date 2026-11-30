// The one error shape of the API: `{ "error": { "code", "message", "details"? } }`.

export type ErrorCode =
  | "bad_request"
  | "validation_failed"
  | "unauthorized"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "service_unavailable"
  | "internal";

export interface ErrorDetail {
  path: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: ErrorDetail[] | undefined;

  constructor(status: number, code: ErrorCode, message: string, details?: ErrorDetail[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(what: string, id: string): ApiError {
  return new ApiError(404, "not_found", `${what} ${id} was not found`);
}

export function conflict(message: string): ApiError {
  return new ApiError(409, "conflict", message);
}
