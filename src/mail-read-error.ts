/** A refused or failed read, by a fixed code that callers turn into their own answers. */
export class MailReadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
