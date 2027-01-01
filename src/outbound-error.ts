/** A refused or failed outbound operation, by a fixed code that reaches the caller. */
export class OutboundError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "OutboundError";
    this.code = code;
  }
}

/** Provider/storage diagnostics never become tool errors or leak mail values. */
export function withOutboundErrors<Args extends unknown[], Result>(
  action: (...args: Args) => Promise<Result>,
) {
  return async (...args: Args): Promise<Result> => {
    try {
      return await action(...args);
    } catch (error) {
      if (error instanceof OutboundError) throw error;
      throw new OutboundError("storage_unavailable");
    }
  };
}
