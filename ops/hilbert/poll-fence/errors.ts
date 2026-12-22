/** Typed poll-fence failures; exit codes 75/76 are RestartPreventExitStatus in units. */
export class PollFenceFailure extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(
    code: string,
    message: string,
    exitCode = 76,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "PollFenceFailure";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function pollFailureExitCode(error: unknown): number {
  const exitCode = (error as { exitCode?: unknown } | null | undefined)
    ?.exitCode;
  return typeof exitCode === "number" &&
    Number.isInteger(exitCode) &&
    exitCode > 0 &&
    exitCode <= 255
    ? exitCode
    : 1;
}
