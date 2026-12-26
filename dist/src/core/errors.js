export class AppError extends Error {
    statusCode;
    code;
    details;
    constructor(message, statusCode = 500, code = 'INTERNAL_ERROR', details) {
        super(message);
        this.name = 'AppError';
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
    }
}
export class ValidationError extends AppError {
    constructor(message, details) {
        super(message, 400, 'VALIDATION_ERROR', details);
    }
}
export class AuthError extends AppError {
    constructor(message = 'Authentication required', statusCode = 401) {
        super(message, statusCode, statusCode === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED');
    }
}
export class ConflictError extends AppError {
    constructor(message) {
        super(message, 409, 'CONFLICT');
    }
}
export class NotFoundError extends AppError {
    constructor(message = 'Resource not found') {
        super(message, 404, 'NOT_FOUND');
    }
}
export class UpdateError extends AppError {
    stage;
    constructor(message, stage, statusCode = 400) {
        super(message, statusCode, 'UPDATE_ERROR', { stage });
        this.stage = stage;
    }
}
