export interface ApiErrorResponse<T = Record<string, unknown>> {
    statusCode: number;
    code: string;
    message: string;
    details?: T;
}
