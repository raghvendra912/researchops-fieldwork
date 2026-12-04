export type SurveyParameter = { name: string; value: string };

export type SurveyUrlContext = Record<string, string>;

// Screenshot-style industry split: the per-entry transaction id ([TOID],
// our ResearchOps session UUID) stays separate from the permanent panelist
// id ([unique_id], the supplier's original respondent reference). `rid`
// follows the client-return contract and also resolves to the session UUID,
// so every client posting rid back maps to exactly one survey attempt.
export const TRANSACTION_PLACEHOLDER = "{{transaction_id}}";
export const RESPONDENT_PLACEHOLDER = "{{respondent_id}}";
export const SESSION_PLACEHOLDER = "{{session_id}}";
export const PROJECT_PLACEHOLDER = "{{project_id}}";
export const AUTOMATIC_SURVEY_PARAMETERS: SurveyParameter[] = [
  { name: "pid", value: TRANSACTION_PLACEHOLDER },
  { name: "uid", value: RESPONDENT_PLACEHOLDER },
];

const RESPONDENT_PARAMETER_KEYS = /^(arid|vid|rid|uid|respondent(?:_id)?|responseid|sessionid|transactionid|toid)$/i;

export function surveyDestinationKey(template: string, preferred?: string) {
  if (!/^https?:\/\//i.test(template) || /\s/.test(template) || template.length > 2048) return null;
  try {
    const url = new URL(template);
    if (url.username || url.password) return null;
    const parameter = detectSurveyRespondentParameter(template, preferred);
    for (const key of [...url.searchParams.keys()]) {
      if (RESPONDENT_PARAMETER_KEYS.test(key) || key === parameter) url.searchParams.delete(key);
    }
    url.hash = "";
    url.searchParams.sort();
    return url.toString();
  } catch { return null; }
}

export function countrySurveyError(markets: Array<{ countryCode: string; surveyUrl?: string }>, parameter?: string, required = false) {
  if (new Set(markets.map((market) => market.countryCode)).size !== markets.length) return "Use one market row per country.";
  if (!required && markets.every((market) => !market.surveyUrl)) return "";
  const destinations = markets.map((market) => surveyDestinationKey(market.surveyUrl ?? "", parameter));
  if (destinations.some((destination) => !destination)) return "Enter a valid survey link for every country.";
  return new Set(destinations).size === markets.length ? "" : "Enter a distinct survey destination for every country. Changing only the respondent ID keeps the same destination.";
}

export function safeSurveyParameterName(value: unknown) {
  const name = String(value ?? "").trim();
  return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : "";
}

export function detectSurveyRespondentParameter(template: string, preferred?: string) {
  const configured = safeSurveyParameterName(preferred);
  try {
    const url = new URL(template);
    if (configured && url.searchParams.has(configured)) return configured;
    for (const [name, value] of url.searchParams) {
      if (/xxxx|\{\{.*(?:respondent|transaction|session|rid|toid).*\}\}|\[.*(?:unique|respondent|rid|toid|scid).*\]/i.test(value)) return safeSurveyParameterName(name);
    }
    for (const name of url.searchParams.keys()) if (RESPONDENT_PARAMETER_KEYS.test(name)) return safeSurveyParameterName(name);
  } catch { /* URL validation is handled by the caller. */ }
  return configured;
}

export function automaticSurveyParameters(template: string, preferred?: string): SurveyParameter[] {
  const detected = detectSurveyRespondentParameter(template, preferred);
  if (!detected) return AUTOMATIC_SURVEY_PARAMETERS;
  return [
    { name: detected, value: TRANSACTION_PLACEHOLDER },
    ...(detected.toLowerCase() === "uid" ? [] : [{ name: "uid", value: RESPONDENT_PLACEHOLDER }]),
  ];
}

export function renameSurveyRespondentParameter(template: string, requested: string) {
  const name = safeSurveyParameterName(requested);
  if (!template || !name) return template;
  const url = new URL(template);
  const current = detectSurveyRespondentParameter(template);
  if (current && current.toLowerCase() !== name.toLowerCase()) {
    const value = url.searchParams.get(current) ?? "";
    url.searchParams.delete(current);
    url.searchParams.set(name, value);
  } else if (!current) {
    url.searchParams.set(name, "");
  }
  return url.toString();
}

const ALIAS_CONTEXT: Record<string, string[]> = {
  project_id: ["project_id", "project_code", "project", "pid", "sur", "svid", "sid", "tid", "survey_id"],
  transaction_id: ["transaction_id", "toid", "session_id", "session_uuid", "attempt_id", "researchops_id", "rid"],
  respondent_id: ["respondent_id", "respondent", "respondent_ref", "unique_id", "userid", "user_id", "r_id", "uid"],
};

function interpolate(template: string, context: SurveyUrlContext) {
  return template.replace(/\{\{([a-z][a-z0-9_]*)\}\}|\{?\[(TOID|UNIQUE_ID|#SCID#|RID)\]\}?/gi, (whole, key: string | undefined, alias: string | undefined) => {
    const lookup = (key ?? alias ?? "").toLowerCase().replace(/^#+|#+$/g, "");
    if (lookup === "toid" || lookup === "scid" || lookup === "rid") return context.transaction_id ?? context.session_id ?? "";
    if (lookup === "unique_id") return context.respondent_id ?? "";
    for (const [canonical, aliases] of Object.entries(ALIAS_CONTEXT)) {
      if (canonical === lookup || aliases.includes(lookup)) return context[canonical] ?? context[lookup] ?? "";
    }
    return context[lookup] ?? "";
  });
}

export function previewSurveyUrl(template: string, parameters: SurveyParameter[], forTest = false) {
  const sample: SurveyUrlContext = forTest
    ? { project_id: "ROP-TEST", transaction_id: "ROP-TEST-TOID-1", respondent_id: "ROP-TEST-USER-1", session_id: "ROP-TEST-TOID-1" }
    : { project_id: "ROP-123", transaction_id: "TOID-SAMPLE-1", respondent_id: "USER-SAMPLE-1", session_id: "TOID-SAMPLE-1" };
  try {
    return buildSurveyUrl(template, parameters, sample).toString();
  } catch {
    return "";
  }
}

export function buildSurveyUrl(template: string, parameters: SurveyParameter[], context: SurveyUrlContext) {
  const target = new URL(interpolate(template, context));
  for (const parameter of parameters) target.searchParams.set(parameter.name, interpolate(parameter.value, context));
  // Older projects may carry stale stored parameter mappings even though the
  // pasted client URL itself identifies the expected attempt-id key (for
  // example Decipium's `vid=`). The visible template contract wins at launch
  // so the client never receives that recognized key blank.
  const detectedRespondentParameter = detectSurveyRespondentParameter(template);
  const transactionId = context.transaction_id ?? context.session_id ?? "";
  if (detectedRespondentParameter && transactionId) target.searchParams.set(detectedRespondentParameter, transactionId);
  return target;
}
