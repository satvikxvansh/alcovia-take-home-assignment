const VALID_CODES = new Set([
  'forbidden',
  'not_found',
  'invalid_request',
  'needs_clarification',
]);

const STATUS_MAP = {
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  needs_clarification: 400,
};

class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AppError';
    this.code = VALID_CODES.has(code) ? code : 'invalid_request';
    this.status = STATUS_MAP[this.code] || 400;
  }
}

module.exports = {
  AppError,
  VALID_CODES,
};
