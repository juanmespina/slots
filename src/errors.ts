/**
 * `code` feeds the machine contract: `--json` prints it in the structured error and the
 * CLI maps it to an exit code (1 general, 2 usage/config, 3 busy, 4 safety).
 */
export type ErrorCode = "general" | "usage" | "config" | "busy" | "safety";

export class SlotsError extends Error {
  override name = "SlotsError";
  constructor(
    message: string,
    readonly code: ErrorCode = "general",
  ) {
    super(message);
  }
}
