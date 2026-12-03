import type { OperatorClient } from "../../../domain/cluster/operatorApi";
import { edgeCasesSectionOf, type EdgeCasesSection } from "../../../domain/edgeCases/edgeCasesConfig";

/**
 * What an entry generated: the `edge_case_generation` section of its current config, so the
 * page shows the specification and the scope of an entry it loads from Campaign History; null when
 * the entry has none.
 */
export async function edgeCaseGenerationInputOfEntry(client: Pick<OperatorClient, "getCampaignConfig">, campaignId: string, signal?: AbortSignal): Promise<EdgeCasesSection | null> {
  const data = await client.getCampaignConfig(campaignId, signal);
  const current = data.versions.find((version) => version.version === data.current_version) ?? data.versions[data.versions.length - 1];
  return current === undefined ? null : edgeCasesSectionOf(current.config);
}
