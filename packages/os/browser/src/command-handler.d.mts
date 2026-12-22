export interface CommandHandler {
  (
    message: unknown,
    sender: { send(value: unknown): unknown },
    connectionCurrent: () => boolean,
  ): Promise<void>;
  readonly dismissGuide: (message: unknown, sender: unknown) => { readonly recorded: true };
}

export function createCommandHandler(
  api: unknown,
  options?: { effects?: unknown },
): CommandHandler;
