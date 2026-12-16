/**
 * The MCP surface: five read-only tools, a list of well-known datasets as a resource, and,
 * optionally, the indian-economic-data skill.
 *
 * MCP TypeScript SDK v2, spec 2026-07-28 (stateless) with the 2025-era fallback. Both serving
 * entries call buildServer() once per request (HTTP) or per connection (stdio), so everything
 * that doesn't depend on the request lives at module scope and is built once.
 */
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import * as z from "zod";
import { datasetGuidance, KNOWN_DATASETS, SEARCH_MAX_RESULTS } from "./catalog.js";
import { type CallContext, type DataGovIn, SUMMARY_MAX_ROWS } from "./datagov.js";
import { UpstreamError } from "./upstream.js";
import { VERSION } from "./version.js";

export const MAX_LIMIT = 1000;

const resourceId = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a data.gov.in resource UUID")
  .describe("Dataset resource UUID, from its data.gov.in page or API link (api.data.gov.in/resource/<id>).");
const fieldId = z.string().regex(/^[A-Za-z0-9_.]{1,100}$/, "invalid field id");
const boundedRecord = <V extends z.ZodType>(value: V, max: number) =>
  z.record(fieldId, value).refine((r) => Object.keys(r).length <= max, `at most ${max} entries`);

const metaInput = z.object({ resource_id: resourceId });

const searchInput = z.object({
  query: z
    .string()
    .trim()
    .min(2)
    .max(200)
    .describe('A few words about the data, e.g. "wholesale onion prices", "rainfall", "district crop production". Fewer words find more.'),
  limit: z.number().int().min(1).max(SEARCH_MAX_RESULTS).default(10),
  offset: z.number().int().min(0).max(10_000).default(0).describe("Pass a previous result's next_offset for more."),
  api_only: z
    .boolean()
    .default(true)
    .describe("Default true: only datasets with an API, the only ones the other tools can read. false also lists file-only datasets."),
});

const filtersInput = boundedRecord(z.string().max(200), 20)
  .optional()
  .describe(
    'Exact match by field id, e.g. {"state": "Punjab"}. Matches the whole value, including letter case and any trailing space; ' +
      "on empty results, check suggestions and the note for possible stored spellings.",
  );

const dataInput = z.object({
  resource_id: resourceId,
  limit: z.number().int().min(1).max(MAX_LIMIT).default(100),
  offset: z.number().int().min(0).max(10_000_000).default(0),
  filters: filtersInput,
  resolve_aliases: z.boolean().optional().describe("Default false. For historical mandi State Kerala or Keralam, combine both overlapping spellings. Omit sort. State grouping uses Kerala."),
  fields: z
    .array(fieldId)
    .max(100)
    .optional()
    .describe('Field ids to return, e.g. ["state", "modal_price"]. Strongly recommended; leave out fields you filter on.'),
  sort: boundedRecord(z.enum(["asc", "desc"]), 3).optional().describe('e.g. {"modal_price": "desc"}.'),
  format: z
    .enum(["rows", "records"])
    .default("rows")
    .describe('"rows" (default, compact): columns once, then one array per record. "records": one object per record.'),
});

const summaryInput = z.object({
  resource_id: resourceId,
  value_field: fieldId.describe('The number field to summarize, e.g. "modal_price".'),
  group_by: z.array(fieldId).max(3).optional().describe('Up to 3 fields to group by, e.g. ["state"]. Leave out for one overall summary.'),
  filters: filtersInput,
  resolve_aliases: z.boolean().optional().describe("Default false. For historical mandi State Kerala or Keralam, combine both overlapping spellings. Omit sort. State grouping uses Kerala."),
  min_value: z.number().optional().describe("Leave out values below this, e.g. prices typed per kg instead of per quintal."),
  max_value: z.number().optional().describe("Leave out values above this."),
  max_rows: z
    .number()
    .int()
    .min(1)
    .max(SUMMARY_MAX_ROWS)
    .optional()
    .describe(`Most records to read (default and maximum ${SUMMARY_MAX_ROWS}).`),
});

const fieldDef = z.looseObject({ id: z.string(), name: z.string().optional(), type: z.string().optional() });

const reportingPeriod = z.object({
  start: z.string().optional(),
  end: z.string().optional(),
  description: z.string().optional(),
});

const suggestions = z.array(z.object({
  field: z.string(), requested: z.string(), suggested: z.string(), reason: z.string(),
})).optional();

const resolution = z.object({
  field: z.string(), requested: z.string(), resolution: z.literal("dataset_alias"),
  queried_values: z.array(z.string()), matched_values: z.array(z.string()),
  matching_records_by_value: z.record(z.string(), z.number()), canonical_value: z.string(),
}).optional();

const guidanceSchema = z.object({
  reporting_period: reportingPeriod,
  notes: z.string(),
  units: z.string().optional(),
  field_units: z.record(z.string(), z.string()).optional(),
  unit_source: z.string().optional(),
  coverage: z.string().optional(),
  warnings: z.array(z.string()).optional(),
  recommended_grouping: z.array(z.string()).optional(),
  related_datasets: z.array(z.object({ resource_id: z.string(), purpose: z.string() })).optional(),
});

const citation = z.object({
  resource_id: z.string(),
  source_url: z.string().describe("API endpoint without credentials."),
  title: z.string().optional(),
  publisher: z.string().optional(),
  publisher_source: z.string().optional(),
  registry_agency: z.string().optional(),
  publisher_hierarchy: z.array(z.string()).optional(),
  resource_updated_at: z.string().optional(),
  reporting_period: reportingPeriod.optional(),
  updated_date: z.string().optional(),
  retrieved_at: z.string(),
});

const coverage = z.object({
  reason: z.enum(["user_limit", "server_limit", "upstream_shortfall", "output_limit"]).optional(),
  recommended_max_rows: z.number().optional(),
  matching_records: z.number().nullable(),
  records_read: z.number().describe("Records in this page or examined for this summary."),
  complete: z.boolean().nullable().describe("All matching rows covered by this result, before exclusions. Null if total unknown."),
});

const metaOutput = z.looseObject({
  citation,
  guidance: guidanceSchema.optional(),
  reporting_period: reportingPeriod.optional(),
  resource_updated_at: z.string().optional(),
  title: z.string().optional(),
  desc: z.unknown().optional(),
  org: z.unknown().optional(),
  sector: z.unknown().optional(),
  source: z.unknown().optional(),
  updated_date: z.unknown().optional(),
  created_date: z.unknown().optional(),
  total: z.unknown().optional().describe("Total record count."),
  field: z.array(fieldDef).optional().describe("The dataset's fields: use these ids in filters, fields and sort."),
  sample_record: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("One record as stored, to show how values are written (letter case, units, date format). Long text is cut."),
  notice: z.string().optional().describe("Pass this on to the user once."),
  retrieved_at: z.string().describe("When this server fetched the answer from data.gov.in (ISO 8601)."),
});

const datasetHit = z.looseObject({
  resource_id: z.string(),
  title: z.string(),
  publisher: z.string().optional(),
  sector: z.array(z.string()).optional(),
  updated: z.string().optional().describe("Catalogue date, retained for compatibility."),
  catalog_updated_at: z.string().optional().describe("Catalogue entry date. Use resource_meta for the resource update."),
  period: z.string().optional().describe("Legacy catalogue period. May be a single publication date."),
  catalog_period: z.string().optional(),
  reporting_period: reportingPeriod.optional().describe("Prefer this verified coverage over the catalogue period."),
  reporting_period_source: z.string().optional(),
  registry_fields: z.array(z.string()).optional().describe("Fields filled from the curated registry snapshot."),
  api: z.boolean().describe("Whether the other tools can read it."),
  high_value: z.boolean().optional(),
  page: z.string().optional().describe("The dataset's page on data.gov.in."),
  file: z.string().optional().describe("Download link, for a dataset without an API."),
  known: z.string().optional().describe("A dataset this server knows well: what to watch for."),
});

const searchOutput = z.looseObject({
  query: z.string(),
  total: z.number().optional().describe("Datasets data.gov.in found for the words."),
  count: z.number().describe("Datasets in this result."),
  offset: z.number(),
  next_offset: z.number().optional().describe("Pass as offset for more. Absent when there are no more."),
  note: z.string().optional(),
  notice: z.string().optional().describe("Pass this on to the user once."),
  retrieved_at: z.string().describe("When this server fetched the answer from data.gov.in (ISO 8601)."),
  datasets: z.array(datasetHit),
});

const dataOutput = z.looseObject({
  suggestions,
  filter_resolution: resolution,
  citation,
  coverage,
  title: z.unknown().optional(),
  total: z.unknown().optional().describe("Records matching the filters, across all pages."),
  count: z.number().describe("Records in this result."),
  offset: z.number(),
  next_offset: z.number().optional().describe("Pass as offset to get the next page. Absent on the last page."),
  note: z.string().optional(),
  retrieved_at: z.string().describe("When this server fetched the answer from data.gov.in (ISO 8601)."),
  columns: z.array(z.string()).optional().describe('format "rows": the field id of each position in a row.'),
  rows: z.array(z.array(z.unknown())).optional().describe('format "rows": one array per record, in columns order.'),
  records: z.array(z.record(z.string(), z.unknown())).optional().describe('format "records": one object per record.'),
});

const statsOutput = z.object({
  count: z.number(),
  min: z.number(),
  p25: z.number(),
  median: z.number(),
  p75: z.number(),
  max: z.number(),
  mean: z.number(),
});

const summaryOutput = z.looseObject({
  suggestions,
  filter_resolution: resolution,
  methodology: z.object({
    quartiles: z.string(),
    excel_equivalent: z.string(),
    rounding_decimal_places: z.number(),
    rounding: z.string(),
    rounded_statistics: z.array(z.string()),
  }),
  citation,
  coverage: coverage.extend({
    excluded_values: z.number().describe("Rows excluded from statistics due to missing, nonnumeric or out-of-range values."),
    groups_omitted: z.number().describe("Groups omitted from the table but retained in overall statistics."),
  }),
  title: z.unknown().optional(),
  total: z.unknown().optional().describe("Records matching the filters."),
  rows_read: z.number().describe("Records read to compute the figures."),
  values_used: z.number().describe("Values that went into the figures, after dropping non-numbers and out-of-range values."),
  value_field: z.string(),
  group_by: z.array(z.string()),
  overall: statsOutput.nullable().describe("Statistics over every value used."),
  columns: z.array(z.string()).optional().describe("The group_by fields, then count, min, p25, median, p75, max, mean."),
  rows: z.array(z.array(z.unknown())).optional().describe("One row per group, sorted by the group values."),
  note: z.string().optional(),
  retrieved_at: z.string().describe("When this server fetched the answer from data.gov.in (ISO 8601)."),
});

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const instructions = (hasSkill: boolean) =>
  "Use data.gov.in for Indian government datasets. " +
  (hasSkill ? "Consult skill://indian-economic-data/SKILL.md for the workflow. " : "") +
  "Use list_known_datasets or data-gov-in://datasets/known for verified IDs. Otherwise call search_datasets with a few words. " +
  "Inspect resource_meta before querying. Apply guidance, check units and coverage dates, and match field IDs and values exactly. " +
  "Use resource_summary for statistics and resource_data for records. Convert numeric strings before arithmetic. " +
  "For historical Kerala mandi totals, set resolve_aliases=true with State Kerala to include both spellings. " +
  "Disclose incomplete coverage, omitted groups and exclusions. Cite title, publisher, source URL and updated_date when available. " +
  "The retrieval date is not the reporting period. Pass notices to the user once.";

const KNOWN_URI = "data-gov-in://datasets/known";

/** The known datasets as Markdown, for the resource. */
const knownDatasetsText = () =>
  [
    "# Datasets this server knows well",
    "",
    "Checked against data.gov.in. For anything else, use search_datasets.",
    "",
    ...KNOWN_DATASETS.map((d) => `- **${d.title}**: \`${d.resource_id}\`. ${d.note}`),
    "",
  ].join("\n");

/** Cache hints for the 2026-07-28 cacheable results: the tool list only changes on deploy. */
const CACHE_HINTS = {
  "tools/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
  "server/discover": { ttlMs: 3_600_000, cacheScope: "public" as const },
  "resources/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
};

const result = (out: Record<string, unknown>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(out) }],
  structuredContent: out,
});

// Expected failures go back to the model as one short line; anything else stays generic.
function failure(e: unknown): CallToolResult {
  const text = e instanceof UpstreamError ? e.message : "Internal error while calling data.gov.in.";
  return { content: [{ type: "text", text }], isError: true };
}

export function buildServer(data: DataGovIn, opts: { skills?: SkillCatalog; context?: CallContext } = {}): McpServer {
  const ctx = opts.context ?? {};
  const server = new McpServer(
    { name: "data-gov-in", version: VERSION },
    { capabilities: { tools: {}, resources: {} }, instructions: instructions(!!opts.skills), cacheHints: CACHE_HINTS },
  );
  const withNotice = (out: Record<string, unknown>) => (ctx.notice ? { ...out, notice: ctx.notice } : out);

  server.registerTool(
    "search_datasets",
    {
      title: "Find data.gov.in datasets",
      description:
        "Search data.gov.in's catalogue of datasets by words and get their resource IDs, titles, publishers, coverage period " +
        "and last update. Prefer reporting_period to the raw period. Choose by reporting period, especially current versus historical prices. Start here when you don't already know a dataset's resource ID. By default only datasets with an API are " +
        "listed, since only those can be read with resource_meta, resource_data and resource_summary. Results with every word come " +
        "first, and datasets this server knows well come first with a note on their quirks. Each call reads 30 of data.gov.in's " +
        "results and returns the best of them; next_offset continues after those. Needs no API key and costs no quota.",
      inputSchema: searchInput,
      outputSchema: searchOutput,
      annotations: readOnly,
    },
    async (args) => {
      try {
        return result(withNotice(await data.search(args, ctx)));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "resource_meta",
    {
      title: "Describe a data.gov.in dataset",
      description:
        "Get a data.gov.in dataset's title, publisher, sector, last update, total record count, fields (id, name, type) " +
        "and one sample record. Apply dataset guidance and warnings when present. Call this before resource_data or resource_summary: filters, field lists, grouping and sorting " +
        "take these field ids, and their letter case differs between datasets. The sample record shows how values are written " +
        "(for example \"Keralam\" or \"Kerala\", a date as dd/mm/yyyy), which filters must match exactly.",
      inputSchema: metaInput,
      outputSchema: metaOutput,
      annotations: readOnly,
    },
    async ({ resource_id }) => {
      try {
        return result(withNotice(await data.meta(resource_id, ctx)));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "resource_data",
    {
      title: "Fetch records from a data.gov.in dataset",
      description:
        "Fetch records from a data.gov.in dataset, with exact-match filters, a field list and sorting. " +
        `At most ${MAX_LIMIT} records per call; page with next_offset. Returns total, count, offset, next_offset, ` +
        'and by default columns plus rows (one array per record); format "records" returns one object per record instead. ' +
        "Pass only the fields you need, and not the ones you filter on: large results are trimmed and paged. " +
        "Disclose partial pages. Row order can change between calls, so pages fetched separately may repeat or miss a few rows; " +
        "for counts, medians or averages over many rows, use resource_summary. " +
        "Number fields sort numerically. Check a date field's type in resource_meta: some datasets sort dates as dd/mm/yyyy text, " +
        "which is not date order; filter on the date instead.",
      inputSchema: dataInput,
      outputSchema: dataOutput,
      annotations: readOnly,
    },
    async (args) => {
      try {
        return result(await data.records(args, ctx));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "resource_summary",
    {
      title: "Summarize a number field by group",
      description:
        "Count, min, quartiles, median, max and mean of one number field (such as modal_price) over every record matching " +
        "exact-match filters, grouped by up to 3 fields (such as state). The server reads the records itself, up to " +
        `${SUMMARY_MAX_ROWS}, so there is nothing to page. Use it for questions like the median onion price by state on a date. ` +
        "min_value and max_value leave out values outside a range, for example prices typed per kg instead of per quintal. " +
        "Group values are trimmed of surrounding spaces. Check units, coverage and exclusions before reporting results.",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: readOnly,
    },
    async (args) => {
      try {
        return result(await data.summary(args, ctx));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "list_known_datasets",
    {
      title: "List verified data.gov.in datasets",
      description: "List the local registry of verified resource IDs, reporting periods, usage notes and known limitations. " +
        "No upstream request. Use search_datasets for other topics and resource_meta for live fields and freshness.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        count: z.number(),
        datasets: z.array(z.object({
          resource_id: z.string(), title: z.string(), description: z.string(), guidance: guidanceSchema,
        })),
      }),
      annotations: { ...readOnly, openWorldHint: false },
    },
    async () => result({
      count: KNOWN_DATASETS.length,
      datasets: KNOWN_DATASETS.map(({ resource_id, title, note }) => ({
        resource_id, title, description: note, guidance: datasetGuidance(resource_id),
      })),
    }),
  );

  server.registerResource(
    "known-datasets",
    KNOWN_URI,
    {
      title: "Datasets this server knows well",
      description: "Resource IDs and quirks of the data.gov.in datasets this server has been checked against.",
      mimeType: "text/markdown",
      cacheHint: { ttlMs: 3_600_000, cacheScope: "public" },
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: knownDatasetsText() }] }),
  );

  opts.skills?.attach(server);
  return server;
}
