export type UnifiedSearchKind = "conversation" | "message" | "project" | "library";
export interface UnifiedSearchResult {
  kind: UnifiedSearchKind;
  id: string;
  title: string;
  snippet: string;
  conversationId?: string;
}
