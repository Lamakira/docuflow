/**
 * The Timer panel's search once a Project is opened from its list.
 *
 * One field filters Projects, then the open Project's Tasks. A search that
 * matched the Project's name has done its work: kept, it would hide Tasks. A
 * Project listed for one of its Tasks keeps it, so that Task is in view.
 */
export function searchAfterOpening(search: string, projectName: string): string {
  return projectName.toLowerCase().includes(search.trim().toLowerCase()) ? '' : search;
}
