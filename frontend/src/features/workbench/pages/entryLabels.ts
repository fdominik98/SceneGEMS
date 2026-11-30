import { pathLabel } from "../../../domain/cluster/historyApi";
import type { CampaignStep } from "../../../domain/cluster/schemas";

/** The first block of an entry id: enough to tell entries apart on a page; the whole id goes in a tooltip. */
export function shortEntryId(campaignId: string): string {
  return campaignId.split("-")[0] ?? campaignId;
}

/** How a page names a task of an entry: by its path counted from 1 (the control node's task id is no number people count by). */
export function taskLabel(path: string, step: CampaignStep, campaignId: string): string {
  return `task ${pathLabel(path, step)} of entry ${shortEntryId(campaignId)}`;
}
