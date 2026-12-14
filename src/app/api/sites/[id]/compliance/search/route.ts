import { z } from "zod";
import { handle, HttpError, json, parseBody, requireDashboardOrToken } from "@/lib/http";
import { getSite } from "@/lib/catalog/store";
import { difyConfig, difyRetrieve } from "@/lib/compliance/dify";
import { checkSentence, defaultJudge } from "@/lib/compliance/judge";
import { ServiceError } from "@/lib/net/service-request";

type Ctx = { params: Promise<{ id: string }> };

export const maxDuration = 120;

const input = z.object({
  query: z.string().trim().min(2).max(400),
  kind: z.enum(["cosmetic", "supplement"]).default("cosmetic"),
  /** true: also let the model judge the sentence against the passages (uses the configured LLM). */
  judge: z.boolean().default(false),
}).strict();

/** Test search against the Dify knowledge base (works while the feature is still disabled). */
export const POST = handle<Ctx>(async (request, { params }) => {
  requireDashboardOrToken(request);
  const { id } = await params;
  const site = await getSite(id);
  const body = await parseBody(request, input);
  const cfg = difyConfig(site);
  if (!cfg) throw new HttpError(400, "Configure the Dify base URL, dataset id and API key first", { code: "not_configured" });
  try {
    if (body.judge) {
      const result = await checkSentence(site, body.query, body.kind, defaultJudge(site));
      return json(result);
    }
    return json({ sentence: body.query, records: await difyRetrieve(cfg, body.query), verdict: null });
  } catch (err) {
    if (err instanceof ServiceError) throw new HttpError(502, "Dify request failed", { code: err.status ? `${err.code}_${err.status}` : err.code });
    throw err;
  }
});
