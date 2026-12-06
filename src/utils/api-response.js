export class ApiResponse {
  constructor(status, payload) {
    this.status = status;
    this.payload = payload;
  }

  static success(data, status = 200, meta) {
    return new ApiResponse(status, {
      success: true,
      data,
      ...(meta ? { meta } : {}),
    });
  }

  static error(status, code, message) {
    return new ApiResponse(status, { success: false, error: { code, message } });
  }

  toJSON() {
    return this.payload;
  }

  send(res) {
    return res.status(this.status).json(this.toJSON());
  }
}
