import { withTracking } from '@shared/client'

export const routes = {
  'home': withTracking('team-tracker', 'home', () => import('./views/TeamDirectoryView.vue')),
  'people': withTracking('team-tracker', 'people', () => import('./views/PeopleDirectoryView.vue')),
  'reports': withTracking('team-tracker', 'reports', () => import('./reports/ReportsHub.vue')),
  'org-dashboard': withTracking('team-tracker', 'org-dashboard', () => import('./views/OrgDashboardView.vue')),
  'team-detail': withTracking('team-tracker', 'team-detail', () => import('./views/TeamRosterView.vue')),
  'person-detail': withTracking('team-tracker', 'person-detail', () => import('./views/PersonProfileView.vue')),
  'unassigned': withTracking('team-tracker', 'unassigned', () => import('./components/UnassignedPeople.vue')),
  'manager-dashboard': withTracking('team-tracker', 'manager-dashboard', () => import('./views/ManagerDashboardView.vue')),
  'manage': withTracking('team-tracker', 'manage', () => import('./views/ManageView.vue')),
}
