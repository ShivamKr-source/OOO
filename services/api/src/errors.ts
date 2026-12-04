import { HttpException } from '@nestjs/common';

export function fail(
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): never {
  throw new HttpException({ code, message, ...details }, status);
}
