import type { Project } from "./project.types";

export function marketProjectId(projectCode: string, countryCode: string, marketNumber?: number) {
  const countryId = projectCode.endsWith(`-${countryCode}`) ? projectCode : `${projectCode}-${countryCode}`;
  return marketNumber === undefined ? countryId : `${countryId}-${marketNumber}`;
}

export function visibleProjectIds(project: Project) {
  if (project.marketProjectIds?.length) return project.marketProjectIds;
  return [project.marketCountryCode ? marketProjectId(project.id, project.marketCountryCode) : project.id];
}
