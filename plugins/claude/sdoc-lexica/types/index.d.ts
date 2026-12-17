// The sdoc-lexica plugin's contract: the values it keeps in $.state.

// What the conversation has been shown (savedState in hooks/handlers.mjs),
// the subagents briefed and what the person allowed for the session
// (register.mjs): a file, a directory's .sdoc files, or the tool at path.
export type SdocLexicaConversation = {
  indexSent: boolean;
  readSeen: string[];
  nudged: string[];
  editAcked: string[];
  opening: string | null;
  usage: { startedAt?: number; tokens?: number } | null;
  briefed: string[];
  allowed: { path: string; kind: 'file' | 'dir' | 'tool' }[];
};

declare module 'claude-code' {
  interface PluginState {
    'sdoc-lexica': { conversation: SdocLexicaConversation };
  }
}
