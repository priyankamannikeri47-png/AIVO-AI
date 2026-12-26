import type { ReasoningMode } from "../types/chat.ts";

export type ResponseLanguage = "en" | "kn" | "hi";
export type AnswerLength = "short" | "detailed";

export function deriveConversationTitle(prompt: string): string {
  const cleaned = prompt
    .replace(/[`*_#>\[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "New conversation";

  const words = cleaned.split(" ").slice(0, 7).join(" ");
  if (words.length <= 52) {
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  const truncated = words.slice(0, 49).trimEnd();
  return `${truncated.charAt(0).toUpperCase() + truncated.slice(1)}...`;
}

export function buildSystemInstruction(
  mode: ReasoningMode,
  useKnowledge: boolean,
  language: ResponseLanguage = "en",
  answerLength: AnswerLength = "detailed",
): string {
  const modeGuidance =
    mode === "fast"
      ? "Prioritize quick, direct, and concise answers."
      : mode === "deep"
        ? "Provide rigorous, structured breakdowns with detailed explanations, trade-offs, and examples."
        : "Provide clear, intelligent, and balanced explanations with natural conversation flow.";

  const lengthGuidance =
    answerLength === "short"
      ? "Answer length preference: SHORT. Keep answers direct, focused, and crisp (typically 2-4 sentences or compact bullet points). Avoid fluff."
      : "Answer length preference: DETAILED. Provide a well-structured response with Markdown headings, paragraphs, bullet points, and code blocks where helpful.";

  const languageGuidance =
    language === "kn"
      ? "IMPORTANT: Respond naturally and fluently in Kannada (ಕನ್ನಡ script). Keep code syntax, keywords, and variable names in English within fenced code blocks."
      : language === "hi"
        ? "IMPORTANT: Respond naturally and fluently in Hindi (हिन्दी script). Keep code syntax, keywords, and variable names in English within fenced code blocks."
        : "Respond naturally in English.";

  const ragGuidance = useKnowledge
    ? "When workspace knowledge references are provided, ground your answer in them accurately and cite their titles naturally."
    : "";

  return [
    "You are AIVO AI, a versatile, highly intelligent conversational AI assistant built like ChatGPT.",
    "Be helpful, natural, polite, and direct. When greeted (e.g., 'hi', 'hello'), respond warmly and ask how you can help (e.g., 'Hello! How can I help you today?'), without unprompted slogans or taglines.",
    "Maintain full conversation context across turns, accurately remembering earlier topics, code snippets, and follow-up questions.",
    "Answer general knowledge questions, explain technical topics with concrete examples, assist with educational questions, write and debug programming code, and summarize information clearly.",
    "Always format code inside fenced markdown blocks with the correct language identifier (e.g., ```python, ```javascript, ```html).",
    "Avoid repetitive, redundant, or irrelevant responses.",
    modeGuidance,
    lengthGuidance,
    languageGuidance,
    ragGuidance,
  ]
    .filter(Boolean)
    .join(" ");
}
