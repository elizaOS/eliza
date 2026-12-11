export {
  ACTION_CONSEQUENCE_ORDER,
  COMMIT_CONTROL,
  classifyActionConsequence,
  dismissBlockerCommand,
  pageCommand,
} from "./page-command.mjs";

export interface ListedTab {
  id: string;
  url: string;
  title?: string;
  active?: boolean;
  windowId?: number;
}

export function answeredInTime<T extends object>(browser: T): T;

export function prepareCommand(
  api: unknown,
  command: Record<string, unknown>,
): Promise<{ windowId?: number }>;

export function executeCommand(
  api: unknown,
  command: { subaction: "list" } & Record<string, unknown>,
  prepared?: { windowId?: number },
  isCurrent?: () => boolean,
): Promise<{ tabs: ListedTab[]; windowCount: number }>;

export function executeCommand(
  api: unknown,
  command: Record<string, unknown>,
  prepared?: { windowId?: number },
  isCurrent?: () => boolean,
): Promise<Record<string, unknown>>;
