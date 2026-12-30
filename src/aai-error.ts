// The throwable form of `ErrorData`. `JSON.stringify` gives the data itself.
//
// This module imports only types: src/validation.ts throws AaiError, and the
// generated validators are built by src/validation.ts, so a runtime import here
// would close a cycle.

import type { ErrorData } from "./generated/errors.ts";

export type ErrorCode = ErrorData["code"];

export class AaiError extends Error {
  readonly code: ErrorCode;
  readonly data: ErrorData;

  constructor(data: ErrorData) {
    super(data.message);
    this.name = "AaiError";
    this.code = data.code;
    this.data = data;
  }

  toJSON(): ErrorData {
    return this.data;
  }
}

export function aaiError(code: ErrorCode, message: string, retryable?: boolean): AaiError {
  return new AaiError({ code, message, ...(retryable === undefined ? {} : { retryable }) });
}

/** Any thrown value as `ErrorData`. Unknown errors become `internal` without their message, which may hold secrets. */
export function toErrorData(error: unknown): ErrorData {
  if (error instanceof AaiError) return error.data;
  return { code: "internal", message: "Internal error." };
}
