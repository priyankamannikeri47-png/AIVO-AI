import { GoogleGenAI } from "@google/genai";
import { env } from "../../config/env.ts";
import type { ReasoningMode, ChatMessage, VectorSearchMatch } from "../../types/chat.ts";
import type { LLMProvider, LLMStreamEvent, LLMStreamRequest } from "./types.ts";

interface GeminiTurn {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

function formatGeminiContents(
  history: ChatMessage[] | undefined,
  currentPrompt: string,
  contextMatches?: VectorSearchMatch[],
): GeminiTurn[] {
  let promptText = currentPrompt.trim();
  if (contextMatches && contextMatches.length > 0) {
    const references = contextMatches
      .map((item) => `- [${item.title}] (${item.category}): ${item.excerpt}`)
      .join("\n");
    promptText = `[Workspace Knowledge References]\n${references}\n\n[User Question]\n${currentPrompt}`;
  }

  const turns: GeminiTurn[] = [];

  if (history && history.length > 0) {
    // Keep up to 20 past conversation messages for deep conversational memory
    const recent = history.slice(-20);
    for (const msg of recent) {
      const text = msg.content?.trim();
      if (!text) continue;
      const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";

      if (turns.length > 0 && turns[turns.length - 1].role === role) {
        turns[turns.length - 1].parts[0].text += `\n\n${text}`;
      } else {
        turns.push({ role, parts: [{ text }] });
      }
    }
  }

  // Gemini contents must begin with a 'user' turn
  while (turns.length > 0 && turns[0].role !== "user") {
    turns.shift();
  }

  // Ensure alternating turns ending with the current user prompt
  if (turns.length > 0 && turns[turns.length - 1].role === "user") {
    turns[turns.length - 1].parts[0].text += `\n\n${promptText}`;
  } else {
    turns.push({ role: "user", parts: [{ text: promptText }] });
  }

  return turns;
}

export class GeminiProvider implements LLMProvider {
  readonly id = "gemini" as const;
  readonly displayName = "Gemini Interactions API";

  private client: GoogleGenAI | null = null;
  private clientApiKey = "";

  private resolveApiKey(): string {
    return process.env.GEMINI_API_KEY?.trim() || env.geminiApiKey;
  }

  private getClient(): GoogleGenAI {
    const apiKey = this.resolveApiKey();
    if (!this.isConfigured()) {
      throw new Error(
        "GEMINI_API_KEY is not configured. Please verify your API key in Settings > Secrets.",
      );
    }
    if (!this.client || this.clientApiKey !== apiKey) {
      this.clientApiKey = apiKey;
      this.client = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });
    }
    return this.client;
  }

  isConfigured(): boolean {
    const apiKey = this.resolveApiKey();
    return apiKey.length > 0 && apiKey !== "MY_GEMINI_API_KEY";
  }

  async *streamChat(request: LLMStreamRequest): AsyncGenerator<LLMStreamEvent, void, unknown> {
    const ai = this.getClient();
    const contents = formatGeminiContents(
      request.messages,
      request.userPrompt,
      request.contextMatches,
    );

    const config = request.systemInstruction
      ? { systemInstruction: request.systemInstruction }
      : undefined;

    const modelName = process.env.GEMINI_MODEL?.trim() || env.geminiModel || "gemini-3.5-flash-lite";

    let responseStream;
    let attempts = 0;
    while (attempts < 2) {
      try {
        responseStream = await ai.models.generateContentStream({
          model: modelName,
          contents,
          ...(config ? { config } : {}),
        });
        break;
      } catch (error: unknown) {
        attempts++;
        if (attempts >= 2) {
          // If multi-turn fails or transient 503 persists, attempt simpler single-prompt fallback
          try {
            const fallbackPrompt = [
              request.systemInstruction ? `[System Instruction]\n${request.systemInstruction}` : "",
              request.userPrompt,
            ]
              .filter(Boolean)
              .join("\n\n");

            responseStream = await ai.models.generateContentStream({
              model: modelName,
              contents: fallbackPrompt,
            });
            break;
          } catch {
            throw error;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }

    if (!responseStream) {
      throw new Error("Failed to initialize response stream.");
    }

    for await (const chunk of responseStream) {
      if (request.signal?.aborted) {
        break;
      }
      const text = chunk.text;
      if (text) {
        yield {
          type: "delta",
          text,
          provider: this.id,
        };
      }
    }

    yield {
      type: "done",
      provider: this.id,
    };
  }
}
