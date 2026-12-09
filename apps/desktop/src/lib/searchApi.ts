import type { UnifiedSearchResult } from "shared/types";
import { getDesktopBackendBase } from "./backendBase";
import { fetchWithBackendStatus } from "./serverApi";

export async function unifiedSearch(query: string): Promise<{ results: UnifiedSearchResult[] }> {
  const response = await fetchWithBackendStatus(
    `${getDesktopBackendBase()}/search?q=${encodeURIComponent(query)}`,
    {
      method: "GET",
      credentials: "include",
    },
  );
  const data = (await response.json().catch(() => ({}))) as {
    results?: UnifiedSearchResult[];
    errorCode?: string;
  };
  if (!response.ok) {
    throw new Error(data.errorCode ?? "search_failed");
  }
  return { results: data.results ?? [] };
}
