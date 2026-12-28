import type { SelectedModel } from '../lib/app-state-types';
import { isModelVisible, resolveSelectedModel } from '../lib/state';
import type { Agent, MessageEntry, Provider, Session, SessionStatus } from '../types';

type AgentSelectionUpdate = {
  value: string | null;
  options: { sessionId?: string | null; persistGlobal: boolean };
};

export function getDefaultPrimaryAgentName(agents: Agent[], preferredAgent?: string | null) {
  const primaryAgents = agents.filter((agent) => !agent.hidden && agent.mode !== 'subagent');
  return (
    primaryAgents.find((agent) => agent.name === preferredAgent)?.name ||
    primaryAgents.find((agent) => agent.name === 'build')?.name ||
    primaryAgents[0]?.name ||
    null
  );
}

export function getBuildAgentName(agents: Agent[]) {
  return agents.find((agent) => agent.name === 'build')?.name || null;
}

export function deriveSelectedModelFromMessages(messages: readonly MessageEntry[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]?.info;
    if (!message) continue;
    // V2 gives a record that named no model, such as an interrupted turn, empty IDs. An older
    // record may predate a model switch, so the session's own model must decide instead.
    if (message.role === 'user') {
      return message.model?.providerID && message.model.modelID ? message.model : null;
    }
    if (!message.providerID || !message.modelID) return null;
    return {
      providerID: message.providerID,
      modelID: message.modelID,
      variant: message.variant,
    } satisfies SelectedModel;
  }

  return null;
}

export function deriveSelectedModelFromSession(session: Session | null | undefined) {
  if (!session?.model) return null;
  return {
    providerID: session.model.providerID,
    modelID: session.model.id,
    variant: session.model.variant,
  } satisfies SelectedModel;
}

export function deriveSelectedAgentFromMessages(messages: MessageEntry[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]?.info;
    if (!message) continue;
    if (message.role === 'user') return message.agent;
    if (message.agent) return message.agent;
  }

  return null;
}

export function reconcileLoadedAgents(args: {
  loadedAgents: Agent[];
  activeSessionId: string | null;
  selectedAgent: string | null;
  sessionSelectedAgent: string | null;
  persistedSelectedAgent: string | null;
  previousAgents?: Agent[];
  draftAgentChosenManually?: boolean;
}) {
  const visibleAgents = args.loadedAgents.filter((agent) => !agent.hidden);
  const primaryAgents = visibleAgents.filter((agent) => agent.mode !== 'subagent');
  let nextSelectedAgent: AgentSelectionUpdate | null = null;

  if (!args.activeSessionId) {
    const configured = primaryAgents.find((agent) => agent.configuredDefault)?.name;
    const followsDefault = args.draftAgentChosenManually === false;
    const defaultAgent = getNewChatDefaultAgent(primaryAgents, args.persistedSelectedAgent);
    const fallback = [
      followsDefault &&
      (configured || args.previousAgents?.some((agent) => agent.configuredDefault))
        ? defaultAgent
        : args.selectedAgent,
      defaultAgent,
    ].find(
      (candidate): candidate is string =>
        !!candidate && primaryAgents.some((agent) => agent.name === candidate)
    );
    if ((fallback ?? null) !== args.selectedAgent) {
      nextSelectedAgent = {
        value: fallback ?? null,
        options: { persistGlobal: false },
      };
    }
  } else if (
    args.selectedAgent &&
    !primaryAgents.some((agent) => agent.name === args.selectedAgent)
  ) {
    nextSelectedAgent = {
      value: null,
      options: {
        sessionId: args.activeSessionId,
        persistGlobal: false,
      },
    };
  } else if (!args.selectedAgent) {
    const fallback = [
      args.sessionSelectedAgent,
      getDefaultPrimaryAgentName(primaryAgents),
      args.persistedSelectedAgent,
    ].find(
      (candidate): candidate is string =>
        !!candidate && primaryAgents.some((agent) => agent.name === candidate)
    );
    if (fallback) {
      nextSelectedAgent = {
        value: fallback,
        options: {
          sessionId: args.activeSessionId,
          persistGlobal: false,
        },
      };
    }
  }

  return { visibleAgents, primaryAgents, nextSelectedAgent };
}

export function getNewChatDefaultAgent(agents: Agent[], rememberedAgent?: string | null) {
  const configured = agents.find(
    (agent) => agent.configuredDefault && !agent.hidden && agent.mode !== 'subagent'
  );
  return getDefaultPrimaryAgentName(agents, configured?.name ?? rememberedAgent);
}

export function reconcileLoadedProviders(args: {
  selectedModel: SelectedModel | null;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  defaultModel?: SelectedModel | null;
  lastSelectedModel?: SelectedModel | null;
  allowHiddenSelectedModel?: boolean;
}) {
  const effectiveModel = resolveSelectedModel(
    args.selectedModel,
    args.providers,
    args.providerDefaults,
    { allowHidden: args.allowHiddenSelectedModel }
  );

  if (args.selectedModel && !effectiveModel) {
    const provider = args.providers.find((item) => item.id === args.selectedModel?.providerID);
    if (
      !provider?.models[args.selectedModel.modelID] &&
      (args.allowHiddenSelectedModel ||
        isModelVisible(args.selectedModel.providerID, args.selectedModel.modelID))
    ) {
      // A catalog refresh can temporarily omit a route. Keep the explicit choice
      // rather than letting the next refresh replace it with another provider.
      return { effectiveModel, nextSelectedModel: undefined };
    }
  }

  if (effectiveModel && args.selectedModel?.variant && !effectiveModel.variant) {
    return {
      effectiveModel,
      nextSelectedModel: {
        providerID: effectiveModel.providerID,
        modelID: effectiveModel.modelID,
      } satisfies SelectedModel,
    };
  }

  if (!effectiveModel && args.providers.length > 0) {
    const candidates = [args.lastSelectedModel, args.defaultModel];
    for (const provider of args.providers) {
      const modelIDs = [args.providerDefaults[provider.id], ...Object.keys(provider.models)];
      for (const modelID of modelIDs) {
        if (modelID) candidates.push({ providerID: provider.id, modelID });
      }
    }
    for (const candidate of candidates) {
      const fallback = resolveSelectedModel(
        candidate ?? null,
        args.providers,
        args.providerDefaults
      );
      if (fallback) {
        return {
          effectiveModel,
          nextSelectedModel: fallback,
        };
      }
    }
    if (args.selectedModel) return { effectiveModel, nextSelectedModel: null };
  }

  return { effectiveModel, nextSelectedModel: undefined };
}

export function isProviderWorking(
  providerID: string,
  statuses: Record<string, SessionStatus>,
  getSessionProviderID: (sessionId: string) => string | null | undefined
) {
  return Object.entries(statuses).some(
    ([sessionId, status]) =>
      (status.type === 'busy' || status.type === 'retry') &&
      getSessionProviderID(sessionId) === providerID
  );
}

export function getActiveProviderSelection(args: {
  activeSessionId?: string | null;
  selectedModel: SelectedModel | null;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  getActiveRalphModel?: (
    sessionId: string | null
  ) => { providerID: string; modelID?: string | null } | null;
}) {
  const ralphModel = args.getActiveRalphModel?.(args.activeSessionId ?? null);
  if (ralphModel?.providerID) {
    return { providerID: ralphModel.providerID, modelID: ralphModel.modelID };
  }

  const selected = resolveSelectedModel(args.selectedModel, args.providers, args.providerDefaults, {
    allowHidden: true,
  });
  if (selected) {
    return { providerID: selected.providerID, modelID: selected.modelID };
  }
  if (args.selectedModel) return null;

  const firstProvider = args.providers[0];
  if (!firstProvider) return null;

  const defaultModelID = args.providerDefaults[firstProvider.id];
  const fallbackModelID =
    (defaultModelID && firstProvider.models[defaultModelID] ? defaultModelID : null) ||
    Object.keys(firstProvider.models)[0];
  if (!fallbackModelID) return null;

  return { providerID: firstProvider.id, modelID: fallbackModelID };
}

export function getUsageLimitNoticeContext(args: {
  sessionId: string;
  messages?: MessageEntry[];
  selectedModelForSession: SelectedModel | null;
  providers: Provider[];
  providerDefaults: Record<string, string>;
  fallbackSelectedModel: SelectedModel | null;
}) {
  const selected = resolveSelectedModel(
    args.selectedModelForSession,
    args.providers,
    args.providerDefaults
  );
  if (selected) {
    return { providerID: selected.providerID, modelID: selected.modelID };
  }

  const derived = resolveSelectedModel(
    deriveSelectedModelFromMessages(args.messages || []),
    args.providers,
    args.providerDefaults
  );
  if (derived) {
    return { providerID: derived.providerID, modelID: derived.modelID };
  }

  return getActiveProviderSelection({
    selectedModel: args.fallbackSelectedModel,
    providers: args.providers,
    providerDefaults: args.providerDefaults,
  });
}
