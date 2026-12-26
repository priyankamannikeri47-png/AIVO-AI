import { env, isPineconeConfigured, redactSecretFromMessage } from "../../config/env.ts";
import { getActiveRepository } from "../database/index.ts";
import { MemoryVectorStore } from "./memoryVectorStore.ts";
import {
  getPineconeConnectionStatus,
  testPineconeConnection,
} from "./pineconeClient.ts";
import { PineconeVectorStore } from "./pineconeVectorStore.ts";
import type { VectorStoreProvider } from "./types.ts";

const memoryVectorStore = new MemoryVectorStore();
const pineconeVectorStore = new PineconeVectorStore();
let initialized = false;

export async function ensureVectorIndexSeeded(): Promise<void> {
  if (initialized) return;
  try {
    const repo = getActiveRepository();
    const docs = await repo.listDocuments();
    for (const doc of docs) {
      await memoryVectorStore.upsertDocument(doc);
    }
    initialized = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[vector] Skipping index seeding:", redactSecretFromMessage(msg));
  }
}

export function getActiveVectorStore(): VectorStoreProvider {
  const status = getPineconeConnectionStatus();
  if (env.vectorProvider === "pinecone" && isPineconeConfigured() && status.connected) {
    return pineconeVectorStore;
  }
  return memoryVectorStore;
}

export {
  getPineconeConnectionStatus,
  memoryVectorStore,
  pineconeVectorStore,
  testPineconeConnection,
};
export type { VectorStoreProvider } from "./types.ts";
