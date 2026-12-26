import crypto from "node:crypto";
import { getActiveRepository, memoryRepository } from "../adapters/database/index.ts";
import { getActiveLLMProvider } from "../adapters/llm/index.ts";
import { ensureVectorIndexSeeded, getActiveVectorStore } from "../adapters/vector/index.ts";
import { redactSecretFromMessage } from "../config/env.ts";
import { HttpError } from "../middleware/errorHandler.ts";
import type {
  ChatMessage,
  CitationItem,
  ConversationDetail,
  ReasoningMode,
  VectorSearchMatch,
} from "../types/chat.ts";
import {
  buildSystemInstruction,
  deriveConversationTitle,
  type AnswerLength,
  type ResponseLanguage,
} from "./titleService.ts";

export interface StreamChatParams {
  userId: string;
  conversationId?: string;
  prompt: string;
  mode: ReasoningMode;
  language?: ResponseLanguage;
  answerLength?: AnswerLength;
  useKnowledge: boolean;
  /** Optional: edit/regenerate from an existing message ID (removes that message and subsequent ones before re-streaming) */
  replaceFromMessageId?: string;
  /** Optional: skip saving a duplicate user message (used when regenerating the latest assistant turn) */
  skipUserAppend?: boolean;
  preferredProvider?: "openai" | "gemini";
  historyFallback?: Array<{ role: "user" | "assistant"; content: string }>;
  signal?: AbortSignal;
}

export type ChatStreamEvent =
  | { type: "meta"; conversationId: string; userMessage: ChatMessage; title: string; mode: ReasoningMode; provider: string; ephemeral?: boolean }
  | { type: "citations"; citations: CitationItem[] }
  | { type: "delta"; text: string }
  | { type: "done"; assistantMessage: ChatMessage; conversation: ConversationDetail; ephemeral?: boolean }
  | { type: "error"; message: string; code?: string };

function logNonFatal(scope: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  console.warn(`[chatService] ${scope} (continuing safely):`, redactSecretFromMessage(msg));
}

async function safeVectorSearch(
  prompt: string,
  topK: number,
  userId: string,
): Promise<VectorSearchMatch[]> {
  try {
    const vectorStore = getActiveVectorStore();
    return await vectorStore.search(prompt, topK, userId);
  } catch (error) {
    logNonFatal("Vector/Pinecone search failed", error);
    return [];
  }
}

export async function* streamChatTurn(
  params: StreamChatParams,
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  const primaryRepo = getActiveRepository();
  let repo = primaryRepo;
  const provider = getActiveLLMProvider(params.preferredProvider);

  try {
    await ensureVectorIndexSeeded();
  } catch (error) {
    logNonFatal("Vector index seeding failed", error);
  }

  const language: ResponseLanguage = params.language || "en";
  const answerLength: AnswerLength = params.answerLength || "detailed";

  let saveHistory = true;
  try {
    const prefs = await repo.getUserPreferences(params.userId);
    saveHistory = prefs ? prefs.saveChatHistory !== false : true;
  } catch (error) {
    logNonFatal("Failed reading preferences from DB, falling back to memory store", error);
    repo = memoryRepository;
  }

  let conversation: ConversationDetail | null = null;
  if (params.conversationId) {
    try {
      conversation = await repo.getConversation(params.conversationId);
    } catch (error) {
      logNonFatal("Failed reading conversation from DB, falling back to memory store", error);
      repo = memoryRepository;
      try {
        conversation = await memoryRepository.getConversation(params.conversationId);
      } catch {
        conversation = null;
      }
    }
  }

  if (conversation && conversation.userId && conversation.userId !== params.userId) {
    throw new HttpError(403, "You do not have access to this conversation.", "FORBIDDEN");
  }

  // Ephemeral / private mode (Privacy setting saveChatHistory = false)
  if (!saveHistory && !conversation) {
    const tempConvId = params.conversationId || `temp_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const tempTitle = deriveConversationTitle(params.prompt);
    const priorMessages: ChatMessage[] = (params.historyFallback || []).map((item, idx) => ({
      id: `hist_${idx}`,
      conversationId: tempConvId,
      role: item.role,
      content: item.content,
      createdAt: now,
    }));

    const userMessage: ChatMessage = {
      id: `msg_${crypto.randomUUID()}`,
      conversationId: tempConvId,
      userId: params.userId,
      role: "user",
      content: params.prompt,
      createdAt: now,
      mode: params.mode,
    };

    yield {
      type: "meta",
      conversationId: tempConvId,
      userMessage,
      title: tempTitle,
      mode: params.mode,
      provider: provider.id,
      ephemeral: true,
    };

    let contextMatches: VectorSearchMatch[] = [];
    if (params.useKnowledge) {
      contextMatches = await safeVectorSearch(params.prompt, 3, params.userId);
      if (contextMatches.length > 0) {
        yield {
          type: "citations",
          citations: contextMatches.map((m) => ({
            documentId: m.documentId,
            title: m.title,
            excerpt: m.excerpt,
            score: m.score,
          })),
        };
      }
    }

    const systemInstruction = buildSystemInstruction(
      params.mode,
      params.useKnowledge && contextMatches.length > 0,
      language,
      answerLength,
    );

    let assembledText = "";
    const llmStream = provider.streamChat({
      messages: params.skipUserAppend ? priorMessages.slice(0, -1) : priorMessages,
      userPrompt: params.prompt,
      mode: params.mode,
      systemInstruction,
      contextMatches,
      signal: params.signal,
    });

    for await (const event of llmStream) {
      if (params.signal?.aborted) break;
      if (event.type === "delta" && event.text) {
        assembledText += event.text;
        yield { type: "delta", text: event.text };
      }
    }

    if (!assembledText.trim() && !params.signal?.aborted) {
      throw new Error("The AI provider returned an empty response. Please try again.");
    }

    const citations: CitationItem[] | undefined =
      contextMatches.length > 0
        ? contextMatches.map((m) => ({
            documentId: m.documentId,
            title: m.title,
            excerpt: m.excerpt,
            score: m.score,
          }))
        : undefined;

    const assistantMessage: ChatMessage = {
      id: `msg_${crypto.randomUUID()}`,
      conversationId: tempConvId,
      userId: params.userId,
      role: "assistant",
      content: assembledText.trim() || "(Response stopped before completion.)",
      createdAt: new Date().toISOString(),
      mode: params.mode,
      provider: provider.id,
      citations,
    };

    const allMessages = params.skipUserAppend
      ? [...priorMessages, assistantMessage]
      : [...priorMessages, userMessage, assistantMessage];

    yield {
      type: "done",
      ephemeral: true,
      assistantMessage,
      conversation: {
        id: tempConvId,
        userId: params.userId,
        title: tempTitle,
        mode: params.mode,
        pinned: false,
        createdAt: now,
        updatedAt: assistantMessage.createdAt,
        messageCount: allMessages.length,
        lastMessagePreview: assistantMessage.content.replace(/\s+/g, " ").trim().slice(0, 110),
        messages: allMessages,
      },
    };
    return;
  }

  // If editing or regenerating from a specific message, truncate from that message forward
  if (conversation && params.replaceFromMessageId) {
    try {
      const truncated = await repo.replaceMessagesFrom(
        conversation.id,
        params.replaceFromMessageId,
      );
      if (truncated) {
        conversation = truncated;
      }
    } catch (error) {
      logNonFatal("Failed truncating conversation in DB", error);
      const idx = conversation.messages.findIndex((m) => m.id === params.replaceFromMessageId);
      if (idx >= 0) {
        conversation = {
          ...conversation,
          messages: conversation.messages.slice(0, idx),
        };
      }
    }
  }

  const isFirstTurn = !conversation || conversation.messages.length === 0;
  let usingEphemeralFallback = false;

  if (!conversation) {
    const newTitle = deriveConversationTitle(params.prompt);
    try {
      conversation = await repo.createConversation({
        id: params.conversationId,
        userId: params.userId,
        title: newTitle,
        mode: params.mode,
      });
    } catch (error) {
      logNonFatal("Failed creating conversation in DB, falling back to memory store", error);
      repo = memoryRepository;
      try {
        conversation = await memoryRepository.createConversation({
          id: params.conversationId,
          userId: params.userId,
          title: newTitle,
          mode: params.mode,
        });
      } catch {
        usingEphemeralFallback = true;
        const now = new Date().toISOString();
        conversation = {
          id: params.conversationId || `temp_${crypto.randomUUID()}`,
          userId: params.userId,
          title: newTitle,
          mode: params.mode,
          pinned: false,
          createdAt: now,
          updatedAt: now,
          messageCount: 0,
          lastMessagePreview: "",
          messages: [],
        };
      }
    }
  } else if (isFirstTurn && (conversation.title === "New conversation" || params.replaceFromMessageId)) {
    const newTitle = deriveConversationTitle(params.prompt);
    try {
      await repo.updateConversation(conversation.id, { title: newTitle, mode: params.mode });
    } catch (error) {
      logNonFatal("Failed updating conversation title in DB", error);
    }
    conversation.title = newTitle;
    conversation.mode = params.mode;
  } else if (conversation.mode !== params.mode) {
    try {
      await repo.updateConversation(conversation.id, { mode: params.mode });
    } catch (error) {
      logNonFatal("Failed updating conversation mode in DB", error);
    }
    conversation.mode = params.mode;
  }

  const priorMessages: ChatMessage[] =
    conversation.messages.length > 0
      ? conversation.messages
      : (params.historyFallback || []).map((item, idx) => ({
          id: `hist_${idx}`,
          conversationId: conversation!.id,
          role: item.role,
          content: item.content,
          createdAt: new Date().toISOString(),
        }));

  let userMessage: ChatMessage;
  if (params.skipUserAppend && conversation.messages.length > 0) {
    userMessage = conversation.messages[conversation.messages.length - 1];
  } else {
    const draftUserMsg = {
      id: `msg_${crypto.randomUUID()}`,
      userId: params.userId,
      role: "user" as const,
      content: params.prompt,
      createdAt: new Date().toISOString(),
      mode: params.mode,
    };
    try {
      if (usingEphemeralFallback) {
        userMessage = { ...draftUserMsg, conversationId: conversation.id };
      } else {
        userMessage = await repo.appendMessage(conversation.id, draftUserMsg);
      }
    } catch (error) {
      logNonFatal("Failed saving user message to DB, keeping in-memory copy", error);
      usingEphemeralFallback = true;
      userMessage = { ...draftUserMsg, conversationId: conversation.id };
    }
  }

  yield {
    type: "meta",
    conversationId: conversation.id,
    userMessage,
    title: conversation.title,
    mode: params.mode,
    provider: provider.id,
    ...(usingEphemeralFallback ? { ephemeral: true } : {}),
  };

  let contextMatches: VectorSearchMatch[] = [];
  if (params.useKnowledge) {
    contextMatches = await safeVectorSearch(params.prompt, 3, params.userId);
    if (contextMatches.length > 0) {
      const citations: CitationItem[] = contextMatches.map((m) => ({
        documentId: m.documentId,
        title: m.title,
        excerpt: m.excerpt,
        score: m.score,
      }));
      yield { type: "citations", citations };
    }
  }

  const systemInstruction = buildSystemInstruction(
    params.mode,
    params.useKnowledge && contextMatches.length > 0,
    language,
    answerLength,
  );

  let assembledText = "";
  let nextSessionId = conversation.providerSessionId;

  const llmStream = provider.streamChat({
    messages: params.skipUserAppend ? priorMessages.slice(0, -1) : priorMessages,
    userPrompt: params.prompt,
    mode: params.mode,
    systemInstruction,
    previousSessionId:
      params.useKnowledge || params.replaceFromMessageId || params.skipUserAppend
        ? undefined
        : conversation.providerSessionId,
    contextMatches,
    signal: params.signal,
  });

  for await (const event of llmStream) {
    if (params.signal?.aborted) {
      break;
    }
    if (event.type === "session" && event.sessionId) {
      nextSessionId = event.sessionId;
    } else if (event.type === "delta" && event.text) {
      assembledText += event.text;
      yield { type: "delta", text: event.text };
    } else if (event.type === "done" && event.sessionId) {
      nextSessionId = event.sessionId;
    }
  }

  if (!assembledText.trim() && !params.signal?.aborted) {
    throw new Error("The AI provider returned an empty response. Please try again.");
  }

  if (nextSessionId && nextSessionId !== conversation.providerSessionId && !usingEphemeralFallback) {
    try {
      await repo.updateConversation(conversation.id, { providerSessionId: nextSessionId });
    } catch (error) {
      logNonFatal("Failed updating provider session ID in DB", error);
    }
  }

  const citations: CitationItem[] | undefined =
    contextMatches.length > 0
      ? contextMatches.map((m) => ({
          documentId: m.documentId,
          title: m.title,
          excerpt: m.excerpt,
          score: m.score,
        }))
      : undefined;

  const draftAssistantMsg = {
    id: `msg_${crypto.randomUUID()}`,
    userId: params.userId,
    role: "assistant" as const,
    content: assembledText.trim() || "(Response stopped before completion.)",
    createdAt: new Date().toISOString(),
    mode: params.mode,
    provider: provider.id,
    citations,
  };

  let assistantMessage: ChatMessage;
  if (usingEphemeralFallback) {
    assistantMessage = { ...draftAssistantMsg, conversationId: conversation.id };
  } else {
    try {
      assistantMessage = await repo.appendMessage(conversation.id, draftAssistantMsg);
    } catch (error) {
      logNonFatal("Failed saving assistant message to DB, returning in-memory message", error);
      usingEphemeralFallback = true;
      assistantMessage = { ...draftAssistantMsg, conversationId: conversation.id };
    }
  }

  let updatedConversation: ConversationDetail | null = null;
  if (!usingEphemeralFallback) {
    try {
      updatedConversation = await repo.getConversation(conversation.id);
    } catch (error) {
      logNonFatal("Failed reloading conversation from DB", error);
      updatedConversation = null;
    }
  }

  if (!updatedConversation) {
    const allMessages = params.skipUserAppend
      ? [...priorMessages, assistantMessage]
      : [...priorMessages, userMessage, assistantMessage];
    updatedConversation = {
      ...conversation,
      updatedAt: assistantMessage.createdAt,
      messageCount: allMessages.length,
      lastMessagePreview: assistantMessage.content.replace(/\s+/g, " ").trim().slice(0, 110),
      messages: allMessages,
    };
  }

  yield {
    type: "done",
    ...(usingEphemeralFallback ? { ephemeral: true } : {}),
    assistantMessage,
    conversation: updatedConversation,
  };
}
