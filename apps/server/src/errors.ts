export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message: string): ApiError => new ApiError(400, "VALIDATION", message);
export const unauthorized = (message = "로그인이 필요합니다."): ApiError =>
  new ApiError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "이 작업을 수행할 권한이 없습니다."): ApiError =>
  new ApiError(403, "FORBIDDEN", message);
export const notFound = (message = "요청한 항목을 찾을 수 없습니다."): ApiError =>
  new ApiError(404, "NOT_FOUND", message);
export const conflict = (message: string): ApiError => new ApiError(409, "CONFLICT", message);
