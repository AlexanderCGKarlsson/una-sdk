export class UnaConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnaConfigurationError";
  }
}

export class UnaHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UnaHttpError";
  }
}

export class UnaMcpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "UnaMcpError";
  }
}

/**
 * An attachment step failed. `code` is the server's policy code
 * (`file_too_large`, `storage_quota_full`, `size_mismatch`,
 * `reservation_expired`, ...) or a local one (`upload_failed`,
 * `invalid_upload_url`, `invalid_upload_response`, `invalid_download_path`).
 * Messages never contain file bytes, metadata, or keys.
 */
export class UnaAttachmentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "UnaAttachmentError";
  }
}
