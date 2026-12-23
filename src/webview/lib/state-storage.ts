import { BrowserPersistence } from './browser-persistence';

export const STORAGE_KEYS = {
  selectedAgent: 'opencode.selectedAgent',
  sessionSelectedAgents: 'opencode.sessionSelectedAgents',
  skippedPlanSessions: 'opencode.skippedPlanSessions',
  planHandoffs: 'opencode.planHandoffs',
  selectedModel: 'opencode.selectedModel',
  lastSelectedModel: 'opencode.lastSelectedModel',
  sessionSelectedModels: 'opencode.sessionSelectedModels',
  modelVariantSelections: 'opencode.modelVariantSelections',
  providerOrder: 'opencode.providerOrder',
  providersConnected: 'opencode.providersConnected',
  providerLimitPins: 'opencode.providerLimitPins',
  quotaWarningDismissals: 'opencode.quotaWarningDismissals',
  resetWarningDismissals: 'opencode.resetWarningDismissals',
  codexLoginWarningDismissal: 'opencode.codexLoginWarningDismissal',
  modelOrder: 'opencode.modelOrder',
  draftPermissionMode: 'opencode.draftPermissionMode',
  sessionPermissionModes: 'opencode.sessionPermissionModes',
  sessionSelectedMcps: 'opencode.sessionSelectedMcps',
  projectPermissionModes: 'opencode.projectPermissionModes',
  projectCurrentDocumentEnabled: 'opencode.projectCurrentDocumentEnabled',
  projectIssuesEnabled: 'opencode.projectIssuesEnabled',
  hiddenProviders: 'opencode.hiddenProviders',
  hiddenModels: 'opencode.hiddenModels',
  addedModels: 'opencode.addedModels',
  removedModels: 'opencode.removedModels',
  pinnedModels: 'opencode.pinnedModels',
  pinnedAgents: 'opencode.pinnedAgents',
  modelDisplayNames: 'opencode.modelDisplayNames',
  modelPickerOpened: 'opencode.modelPickerOpened',
  lastSeenSessions: 'opencode.lastSeenSessions',
  completedSessionResponses: 'opencode.completedSessionResponses',
  interruptedSessionResponses: 'opencode.interruptedSessionResponses',
  queuedMessages: 'opencode.queuedMessages',
  queuedMessageEdit: 'opencode.queuedMessageEdit',
  inputDraft: 'opencode.inputDraft',
  nativeFormDrafts: 'opencode.nativeFormDrafts.v1',
  rejectedToolCalls: 'opencode.rejectedToolCalls.v1',
  inputDraftFiles: 'opencode.inputDraftFiles',
  inputDraftProblems: 'opencode.inputDraftProblems',
  messageEditDraftText: 'opencode.messageEditDraftText',
  messageEditDraftFiles: 'opencode.messageEditDraftFiles',
  lastActiveSessionId: 'opencode.lastActiveSessionId',
  lastOpenedView: 'opencode.lastOpenedView',
  editorViewId: 'opencode.editorViewId',
  workspacePath: 'opencode.workspacePath',
  manualWorkspaceSelection: 'opencode.manualWorkspaceSelection',
  showThinking: 'opencode.showThinking',
  todoListCollapsed: 'opencode.todoListCollapsed',
  skillSettingsHideDisabled: 'opencode.skillSettingsHideDisabled',
  mcpSettingsHideDisabled: 'opencode.mcpSettingsHideDisabled',
  starterHintsDismissed: 'opencode.starterHintsDismissed',
  typingSplashesDisabled: 'opencode.typingSplashesDisabled',
} as const;

const browserPersistence = new BrowserPersistence();

export function readStored<T>(key: string): T | null {
  return browserPersistence.get<T>(key) ?? null;
}

export function writeStored<T>(key: string, value: T) {
  if (value === null || value === undefined) {
    browserPersistence.remove(key);
    return;
  }
  browserPersistence.set(key, value);
}
