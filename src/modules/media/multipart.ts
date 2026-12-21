import type { Request, Response } from 'express';
import multer from 'multer';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';

export interface UploadedFile {
  buffer: Buffer;
  size: number;
}

/**
 * Reads one file from a multipart/form-data body (field `field`) into memory. Runs inside the
 * handler, i.e. after the auth guard and the upload rate limit, so anonymous or throttled
 * requests never get their bodies parsed. Errors use the mock's codes and messages.
 */
export async function readSingleFile(
  request: Request,
  response: Response,
  options: { field: string; maxBytes: number; tooLargeMessage: string },
): Promise<UploadedFile | undefined> {
  if (!request.is('multipart/form-data')) {
    throw new AppException(400, ErrorCode.BAD_REQUEST, 'Expected multipart form data.');
  }
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: options.maxBytes,
      files: 1,
      fields: 5,
      fieldSize: 1024,
      parts: 6,
      headerPairs: 50,
    },
  }).single(options.field);

  await new Promise<void>((resolve, reject) => {
    upload(request, response, (error: unknown) => {
      if (!error) return resolve();
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          return reject(new AppException(413, ErrorCode.FILE_TOO_LARGE, options.tooLargeMessage));
        }
        return reject(
          new AppException(400, ErrorCode.BAD_REQUEST, 'Send one file in the "file" field.'),
        );
      }
      // Malformed multipart body (busboy): the client's fault, never a 500.
      reject(new AppException(400, ErrorCode.BAD_REQUEST, 'Expected multipart form data.'));
    });
  });
  const file = (request as Request & { file?: Express.Multer.File }).file;
  return file ? { buffer: file.buffer, size: file.size } : undefined;
}
