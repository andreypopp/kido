export const buildMarker = 'KOAPP_DASHBOARD_BUILD_ID';

export function renderDashboard(template: string, build: string): string {
  const parts = template.split(buildMarker);
  if (parts.length !== 3) throw new Error('Invalid dashboard document template.');
  return parts.join(build);
}
