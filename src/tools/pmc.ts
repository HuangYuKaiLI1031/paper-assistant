import { doiId } from "../lib/citations.js";
import { httpGetText } from "./httpClient.js";

const bucket = "https://pmc-oa-opendata.s3.amazonaws.com/";
interface Location {
  is_oa?: boolean;
  version?: string;
  landing_page_url?: string;
}

// OpenAlex can list the version of record in PMC without a direct PDF URL.
export function publishedPmcId(locations: unknown): string | undefined {
  if (!Array.isArray(locations)) return;
  for (const loc of locations as Location[]) {
    if (loc?.is_oa !== true || loc.version !== "publishedVersion") continue;
    const id = loc.landing_page_url?.match(
      /^https?:\/\/(?:pmc\.ncbi\.nlm\.nih\.gov|www\.ncbi\.nlm\.nih\.gov\/pmc|europepmc\.org)\/articles\/(PMC\d+)\/?$/i,
    )?.[1];
    if (id) return id.toUpperCase();
  }
  return undefined;
}

// See https://pmc-oa-opendata.s3.amazonaws.com/README.txt for the versioned
// metadata layout. Only a public, non-retracted article with this DOI is eligible.
export async function publishedPmcPdf(pmcid: string, doi: string, signal?: AbortSignal) {
  if (!/^PMC\d+$/.test(pmcid) || !doiId(doi)) return;
  const listing = await httpGetText(
    bucket + "?list-type=2&prefix=" + pmcid + ".&delimiter=%2F&max-keys=20",
    12,
    signal,
  );
  if (listing.includes("<IsTruncated>true</IsTruncated>")) return;
  const versions = [...listing.matchAll(/<Prefix>(PMC\d+)\.(\d+)\/<\/Prefix>/g)]
    .filter((m) => m[1] === pmcid)
    .map((m) => Number(m[2]));
  if (!versions.length) return;
  const version = Math.max(...versions);
  if (!Number.isSafeInteger(version) || version < 1) return;
  const id = pmcid + "." + version;
  const key = id + "/" + id;
  const metadata = JSON.parse(await httpGetText(bucket + key + ".json", 12, signal));
  if (
    metadata?.pmcid !== pmcid ||
    Number(metadata.version) !== version ||
    typeof metadata.doi !== "string" ||
    doiId(metadata.doi) !== doiId(doi) ||
    metadata.is_pmc_openaccess !== true ||
    metadata.is_manuscript !== false ||
    metadata.is_retracted !== false ||
    metadata.is_historical_ocr === true ||
    typeof metadata.pdf_url !== "string" ||
    metadata.pdf_url.split("?")[0] !== "s3://pmc-oa-opendata/" + key + ".pdf"
  )
    return;
  return {
    url: bucket + key + ".pdf",
    id,
    license: typeof metadata.license_code === "string" ? metadata.license_code : "",
  };
}
