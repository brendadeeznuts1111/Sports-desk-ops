import type { Brand } from "./brand.ts";

export type Millis = Brand<number, "ms">;
export type Bytes = Brand<number, "B">;
export type Seconds = Brand<number, "s">;
export type Count = Brand<number, "count">;

export const ms = (n: number): Millis => n as Millis;
export const bytes = (n: number): Bytes => n as Bytes;
export const sec = (n: number): Seconds => n as Seconds;
export const count = (n: number): Count => n as Count;
